import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireTargetLock,
  initialTargetState,
  listTargetStates,
  loadTargetState,
  MAX_PAUSE_MS,
  readTargetLockStatus,
  saveTargetState,
  setTargetPause,
} from "../src/supervisor/state.ts";
import { leaveOrphanedTargetLock } from "./helpers.ts";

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
  assert.equal(await readTargetLockStatus("svc-a", stateDir), "unlocked");
  const lock1 = await acquireTargetLock("svc-a", stateDir);
  assert.ok(lock1 !== null);

  assert.equal(await readTargetLockStatus("svc-a", stateDir), "held");
  const lock2 = await acquireTargetLock("svc-a", stateDir);
  assert.equal(lock2, null);

  await Promise.all([lock1.release(), lock1.release()]);
  const lock3 = await acquireTargetLock("svc-a", stateDir);
  assert.ok(lock3 !== null);
  await lock1.release();
  assert.equal(await acquireTargetLock("svc-a", stateDir), null);
  await lock3.release();
});

test("a lock handle cannot release a replacement owned by a different token", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-lock-replaced-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const target = "replaced";
  const original = await acquireTargetLock(target, stateDir);
  assert.ok(original);
  const dir = join(stateDir, "state");
  const [name] = await readdir(dir);
  assert.ok(typeof name === "string" && name.endsWith(".lock"));
  const path = join(dir, name);
  const before = JSON.parse(await readFile(path, "utf8"));
  await rm(path);
  const replacement = await acquireTargetLock(target, stateDir);
  assert.ok(replacement);
  const after = await readFile(path, "utf8");
  assert.notEqual(JSON.parse(after).token, before.token);

  await original.release();
  assert.equal(await readFile(path, "utf8"), after);
  assert.equal(await acquireTargetLock(target, stateDir), null);
  await replacement.release();
});

test("preserves live locks across forward and backward timestamp changes", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-live-lock-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const lock = await acquireTargetLock("svc-b", stateDir);
  assert.ok(lock);
  const statePath = join(stateDir, "state");
  const [file] = await readdir(statePath);
  assert.ok(typeof file === "string" && file.endsWith(".lock"));
  const path = join(statePath, file);
  const payload = JSON.parse(await readFile(path, "utf8"));
  for (const delta of [-86_400_000, 86_400_000]) {
    const shifted = new Date(Date.now() + delta);
    await writeFile(path, JSON.stringify({ ...payload, acquiredAt: shifted.toISOString() }));
    await utimes(path, shifted, shifted);
    assert.equal(await acquireTargetLock("svc-b", stateDir), null);
    assert.equal((await setTargetPause("svc-b", 60_000, stateDir)).status, "busy");
  }
  await lock.release();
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

test("concurrent orphaned lock takeover grants at most one new lock", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-concurrent-orphan-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await leaveOrphanedTargetLock("svc-d", stateDir);

  const results = await Promise.all(Array.from({ length: 8 }, () => acquireTargetLock("svc-d", stateDir)));
  const winners = results.filter((item) => item !== null);
  assert.equal(winners.length, 1);
  assert.equal(await acquireTargetLock("svc-d", stateDir), null);
  await winners[0]?.release();
  assert.deepEqual(await readdir(join(stateDir, "state")), []);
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

test("corrupt ownership, permission errors and an existing reaper guard stay busy", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-lock-ambiguous-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await leaveOrphanedTargetLock("svc-reap", stateDir);
  const [name] = await readdir(join(stateDir, "state"));
  assert.ok(typeof name === "string" && name.endsWith(".lock"));
  const path = join(stateDir, "state", name);
  const owner = await readFile(path, "utf8");
  const { pid, ...record } = JSON.parse(owner);
  const past = new Date(Date.now() - 86_400_000);
  for (const corrupt of ["{broken", JSON.stringify(record), JSON.stringify({ ...record, pid: 0 })]) {
    await writeFile(path, corrupt);
    await utimes(path, past, past);
    assert.equal(await readTargetLockStatus("svc-reap", stateDir), "corrupt");
    assert.equal(await acquireTargetLock("svc-reap", stateDir), null);
    assert.equal(await readFile(path, "utf8"), corrupt);
  }
  await writeFile(path, owner);
  assert.equal(await readTargetLockStatus("svc-reap", stateDir), "orphaned");
  const realKill = process.kill;
  const killMock = t.mock.method(process, "kill", (candidate: number, signal?: number | NodeJS.Signals) => {
    if (candidate === pid && signal === 0) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    return realKill(candidate, signal);
  });
  try {
    assert.equal(await readTargetLockStatus("svc-reap", stateDir), "permission_denied");
    assert.equal(await acquireTargetLock("svc-reap", stateDir), null);
  } finally {
    killMock.mock.restore();
  }

  const guard = path + ".reap";
  await writeFile(guard, JSON.stringify({ pid: process.pid, token: "live-guard", acquiredAt: past.toISOString() }));
  assert.equal(await readTargetLockStatus("svc-reap", stateDir), "reaping");
  await writeFile(guard, JSON.stringify({ pid, token: "existing-guard", acquiredAt: past.toISOString() }));
  assert.equal(await acquireTargetLock("svc-reap", stateDir), null);
  assert.equal(await readTargetLockStatus("svc-reap", stateDir), "reap_blocked");
  assert.equal(await readFile(path, "utf8"), owner);
  assert.match(await readFile(guard, "utf8"), /existing-guard/);

  await rm(guard);
  await symlink(join(stateDir, "missing"), guard);
  assert.equal(await readTargetLockStatus("svc-reap", stateDir), "reap_blocked");
  assert.equal(await acquireTargetLock("svc-reap", stateDir), null);
  await rm(path);
  await mkdir(path);
  assert.equal(await readTargetLockStatus("svc-reap", stateDir), "unreadable");
  assert.equal(await acquireTargetLock("svc-reap", stateDir), null);
});

test("setTargetPause validates ttlMs bounds directly", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-pause-range-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  for (const badTtl of [0, -1, 1.5, MAX_PAUSE_MS + 1]) {
    await assert.rejects(setTargetPause("svc-p", badTtl, stateDir), RangeError);
  }
});
