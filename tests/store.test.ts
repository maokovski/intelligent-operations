import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendIncident, readRecentIncidents } from "../src/incidents/store.ts";
import type { IncidentRecord } from "../src/types.ts";

function makeIncident(id: string, target: string, startedAt: string): IncidentRecord {
  return {
    id,
    target,
    startedAt,
    endedAt: startedAt,
    outcome: "escalated",
    evidence: { reason: "test" },
  };
}

test("appendIncident writes daily JSONL with 0600 permissions", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-store-mode-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const file = await appendIncident(makeIncident("inc-1", "svc", "2026-12-01T10:00:00.000Z"), stateDir);
  if (process.platform !== "win32") {
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o600);
  }
});

test("readRecentIncidents skips invalid entries, clamps limits, stops across files, and rethrows non-ENOENT", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-store-read-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const fileDay1 = await appendIncident(makeIncident("d1-1", "svc-a", "2026-11-30T10:00:00.000Z"), stateDir);
  await appendIncident(makeIncident("d2-1", "svc-a", "2026-12-01T10:00:00.000Z"), stateDir);
  const fileDay2 = await appendIncident(makeIncident("d2-2", "svc-a", "2026-12-01T11:00:00.000Z"), stateDir);

  await writeFile(
    fileDay2,
    [
      "",
      "null",
      "[]",
      "123",
      JSON.stringify({ id: "missing-fields" }),
      "",
    ].join("\n") + "\n",
    { flag: "a", encoding: "utf8" },
  );
  // Make an unreadable .jsonl directory entry to verify readFile failure is skipped gracefully.
  await mkdir(join(stateDir, "incidents", "2026-12-02-dir.jsonl"));

  // Limit 1 stops before scanning day1.
  const one = await readRecentIncidents(stateDir, { limit: 1 });
  assert.deepEqual(one.map((r) => r.id), ["d2-2"]);

  // Limit <= 0 clamps to 1; Infinity falls back to 20; 999 clamps to 500.
  assert.equal((await readRecentIncidents(stateDir, { limit: 0 })).length, 1);
  assert.equal((await readRecentIncidents(stateDir, { limit: -5 })).length, 1);
  assert.equal((await readRecentIncidents(stateDir, { limit: Infinity })).length, 3);
  assert.equal((await readRecentIncidents(stateDir, { limit: 999 })).length, 3);
  assert.ok(fileDay1.endsWith("2026-11-30.jsonl"));

  // Non-ENOENT error on incidents dir is rethrown.
  const badStateDir = await mkdtemp(join(tmpdir(), "ioa-store-bad-"));
  t.after(() => rm(badStateDir, { recursive: true, force: true }));
  await writeFile(join(badStateDir, "incidents"), "not-a-directory", "utf8");
  await assert.rejects(readRecentIncidents(badStateDir), { code: "ENOTDIR" });
});
