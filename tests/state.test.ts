import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireTargetLock,
  initialTargetState,
  listTargetStates,
  loadTargetState,
  saveTargetState,
} from "../src/supervisor/state.ts";

test("saves and loads target state safely including traversal-like target names", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-state-"));
  const weirdName = "../etc/passwd?service=demo";
  const initial = initialTargetState(weirdName, "2026-11-30T00:00:00.000Z");
  initial.consecutiveFailures = 3;
  initial.openIncidentId = "inc-42";

  const savedPath = await saveTargetState(initial, stateDir);
  assert.ok(savedPath.startsWith(join(stateDir, "state")));

  const loaded = await loadTargetState(weirdName, stateDir);
  assert.deepEqual(loaded, initial);

  const listed = await listTargetStates(stateDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.target, weirdName);
});

test("enforces mutual exclusion with per-target lock", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-lock-"));
  const lock1 = await acquireTargetLock("svc-a", stateDir);
  assert.ok(lock1 !== null);

  const lock2 = await acquireTargetLock("svc-a", stateDir);
  assert.equal(lock2, null);

  await lock1.release();
  const lock3 = await acquireTargetLock("svc-a", stateDir);
  assert.ok(lock3 !== null);
  await lock3.release();
});

test("recovers stale lock and prevents old holder from releasing newer holder lock", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-stale-lock-"));
  const baseNow = 1_700_000_000_000;

  const oldLock = await acquireTargetLock("svc-b", stateDir, 5000, baseNow);
  assert.ok(oldLock !== null);

  // Stale takeover 10 seconds later
  const newLock = await acquireTargetLock("svc-b", stateDir, 5000, baseNow + 10_000);
  assert.ok(newLock !== null);

  // Old holder releasing must NOT delete newLock's lock file
  await oldLock.release();
  const contended = await acquireTargetLock("svc-b", stateDir, 5000, baseNow + 11_000);
  assert.equal(contended, null);

  await newLock.release();
  const reacquired = await acquireTargetLock("svc-b", stateDir, 5000, baseNow + 12_000);
  assert.ok(reacquired !== null);
  await reacquired.release();
});

test("listTargetStates skips malformed json files", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-list-"));
  await saveTargetState(initialTargetState("good", "2026-11-30T00:00:00.000Z"), stateDir);
  await writeFile(join(stateDir, "state", "corrupt.json"), "{broken", "utf8");

  const entries = await readdir(join(stateDir, "state"));
  assert.equal(entries.length, 2);

  const states = await listTargetStates(stateDir);
  assert.equal(states.length, 1);
  assert.equal(states[0]?.target, "good");
});

test("loadTargetState rejects invalid optional fields or invalid lifecycle", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-invalid-state-"));
  const valid = initialTargetState("svc-c", "2026-11-30T00:00:00.000Z");
  const path = await saveTargetState(valid, stateDir);

  await writeFile(path, JSON.stringify({ ...valid, lastUnknownAt: null }), "utf8");
  await assert.rejects(loadTargetState("svc-c", stateDir));

  await writeFile(path, JSON.stringify({ ...valid, pausedUntil: "invalid-date" }), "utf8");
  await assert.rejects(loadTargetState("svc-c", stateDir));

  await writeFile(path, JSON.stringify({ ...valid, lifecycle: "bogus" }), "utf8");
  await assert.rejects(loadTargetState("svc-c", stateDir));
});

test("concurrent stale lock takeover grants at most one new lock", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-concurrent-stale-"));
  const baseNow = 1_700_000_000_000;

  const stale = await acquireTargetLock("svc-d", stateDir, 1000, baseNow);
  assert.ok(stale !== null);

  const [a, b, c] = await Promise.all([
    acquireTargetLock("svc-d", stateDir, 1000, baseNow + 5000),
    acquireTargetLock("svc-d", stateDir, 1000, baseNow + 5000),
    acquireTargetLock("svc-d", stateDir, 1000, baseNow + 5000),
  ]);

  const winners = [a, b, c].filter((item) => item !== null);
  assert.equal(winners.length, 1);
  await winners[0]?.release();
});
