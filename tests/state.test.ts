import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireTargetLock,
  initialTargetState,
  listTargetStates,
  loadTargetState,
  MAX_PAUSE_MS,
  saveTargetState,
  setTargetPause,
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

test("targetKey handles all-punctuation names without collision, listTargetStates sorts and filters, and saveTargetState cleans up tmp on failure", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-state-edge-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  assert.deepEqual(await listTargetStates(stateDir), []);

  const s1 = initialTargetState("///", "2026-12-01T00:00:00.000Z");
  const s2 = initialTargetState("...", "2026-12-01T00:00:00.000Z");
  const p1 = await saveTargetState(s1, stateDir);
  const p2 = await saveTargetState(s2, stateDir);
  assert.notEqual(p1, p2);
  assert.ok(p1.startsWith(join(stateDir, "state")));
  assert.ok(p2.startsWith(join(stateDir, "state")));

  await writeFile(join(stateDir, "state", "README.txt"), "ignore", "utf8");
  await writeFile(join(stateDir, "state", "null.json"), "null", "utf8");
  await writeFile(join(stateDir, "state", "arr.json"), "[]", "utf8");

  const listed = await listTargetStates(stateDir);
  assert.deepEqual(
    listed.map((s) => s.target),
    ["...", "///"],
  );

  // Force rename failure by creating a directory at target state path; tmp file must be cleaned up.
  const dirState = initialTargetState("dir-target", "2026-12-01T00:00:00.000Z");
  const dirPath = await saveTargetState(dirState, stateDir);
  await rm(dirPath);
  await mkdir(dirPath);
  await assert.rejects(saveTargetState(dirState, stateDir));
  const leftoverTmp = (await readdir(join(stateDir, "state"))).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftoverTmp, []);
});

test("loadTargetState rejects non-object JSON, mismatched target, invalid fields, and rethrows non-ENOENT", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-state-validate-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const valid = initialTargetState("svc-v", "2026-12-01T00:00:00.000Z");
  const path = await saveTargetState(valid, stateDir);

  for (const invalid of [
    "null",
    "[]",
    JSON.stringify({ ...valid, target: "other" }),
    JSON.stringify({ ...valid, consecutiveFailures: -1 }),
    JSON.stringify({ ...valid, consecutiveFailures: 1.5 }),
    JSON.stringify({ ...valid, attemptTimestamps: [123] }),
    JSON.stringify({ ...valid, lastAlertedOutcome: "healthy" }),
    JSON.stringify({ ...valid, lastOutcome: "bogus" }),
  ]) {
    await writeFile(path, invalid, "utf8");
    await assert.rejects(loadTargetState("svc-v", stateDir));
  }

  await rm(path);
  await mkdir(path);
  await assert.rejects(loadTargetState("svc-v", stateDir), { code: "EISDIR" });
});

test("lock reaping falls back to mtime on corrupt lock payload and handles stale .reap guards", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-lock-mtime-reap-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const lockA = await acquireTargetLock("svc-mtime", stateDir);
  assert.ok(lockA);
  const lockFile = (await readdir(join(stateDir, "state"))).find((f) => f.endsWith(".lock"));
  assert.ok(lockFile);
  const lockPath = join(stateDir, "state", lockFile);

  // Corrupt lock payload with fresh mtime -> must NOT be reaped.
  await writeFile(lockPath, "{corrupt", "utf8");
  assert.equal(await acquireTargetLock("svc-mtime", stateDir, 5000), null);

  // Valid JSON missing acquiredAt with fresh mtime -> must NOT be reaped.
  await writeFile(lockPath, JSON.stringify({ pid: 1, token: "x" }), "utf8");
  assert.equal(await acquireTargetLock("svc-mtime", stateDir, 5000), null);

  // Backdate mtime past staleMs -> reaped via mtime fallback.
  const past = new Date(Date.now() - 20_000);
  await utimes(lockPath, past, past);
  const lockB = await acquireTargetLock("svc-mtime", stateDir, 5000);
  assert.ok(lockB);

  // Double release is idempotent.
  await lockB.release();
  await lockB.release();

  // Active .reap guard prevents reaping; stale .reap guard (>10s) is cleared and lock acquired.
  const nowMs = Date.now();
  const staleLock = await acquireTargetLock("svc-reap", stateDir, 5000, nowMs - 20_000);
  assert.ok(staleLock);
  const reapName = (await readdir(join(stateDir, "state"))).find((f) => f.endsWith(".lock") && f !== lockFile);
  assert.ok(reapName);
  const reapPath = join(stateDir, "state", `${reapName}.reap`);

  await writeFile(reapPath, JSON.stringify({ pid: 1, token: "fresh", acquiredAt: new Date(nowMs).toISOString() }), "utf8");
  assert.equal(await acquireTargetLock("svc-reap", stateDir, 5000, nowMs), null);

  await writeFile(
    reapPath,
    JSON.stringify({ pid: 1, token: "stale", acquiredAt: new Date(nowMs - 15_000).toISOString() }),
    "utf8",
  );
  const reapedLock = await acquireTargetLock("svc-reap", stateDir, 5000, nowMs);
  assert.ok(reapedLock);
  await reapedLock.release();
});

test("setTargetPause validates ttlMs bounds directly", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-pause-range-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  for (const badTtl of [0, -1, 1.5, MAX_PAUSE_MS + 1]) {
    await assert.rejects(setTargetPause("svc-p", badTtl, stateDir), RangeError);
  }
});
