import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { IncidentRecord } from "../src/types.ts";
import {
  createAlertRecord,
  createFileAlertNotifier,
  enqueueAlert,
  readPendingAlerts,
} from "../src/verification/notifier.ts";

test("reads empty list when outbox file does not exist", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-empty-"));
  const alerts = await readPendingAlerts(stateDir);
  assert.deepEqual(alerts, []);
});

test("imports valid legacy pending alerts and preserves the original file", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const incident: IncidentRecord = {
    id: "inc-1",
    target: "proxy-svc",
    startedAt: "2026-11-30T00:00:00.000Z",
    endedAt: "2026-11-30T00:00:01.000Z",
    outcome: "escalated",
    evidence: { reason: "verification failed after action" },
  };
  const alert = createAlertRecord(incident, { severity: "high", priority: "P1" });
  const legacy = join(stateDir, "alerts", "pending.jsonl");
  const raw = [
    JSON.stringify(alert),
    "{broken-line",
    JSON.stringify({ ...alert, status: "sent" }),
    JSON.stringify({ ...alert, severity: "urgent" }),
    JSON.stringify({ id: "missing-fields" }),
    "null",
    "[]",
    '"text"',
    "",
  ].join("\n");
  await mkdir(join(stateDir, "alerts"));
  await writeFile(legacy, raw);
  assert.deepEqual(await readPendingAlerts(stateDir), [alert]);

  const other = { ...alert, id: "other-target", target: "other" };
  const outbox = await enqueueAlert(other, stateDir);
  assert.equal(outbox, join(stateDir, "alerts", "outbox.json"));
  assert.deepEqual(await readPendingAlerts(stateDir), [alert, other]);

  const sent = { ...alert, id: "already-sent", status: "sent" };
  const newIncident = { ...alert, id: "different-incident", incidentId: "inc-2" };
  await writeFile(outbox, JSON.stringify([alert, other, sent, newIncident]));
  const notifier = createFileAlertNotifier(stateDir);
  await notifier.resolve(alert.target, alert.incidentId);
  await notifier.resolve(alert.target, alert.incidentId);
  assert.deepEqual(await readPendingAlerts(stateDir), [other, newIncident]);
  assert.deepEqual(
    JSON.parse(await readFile(outbox, "utf8")),
    [{ ...alert, status: "resolved" }, other, sent, newIncident],
  );
  assert.equal(await readFile(legacy, "utf8"), raw);

  await writeFile(outbox, "{invalid");
  await assert.rejects(readPendingAlerts(stateDir), /invalid alerts\/outbox.json/);
  await assert.rejects(enqueueAlert(other, stateDir), /invalid alerts\/outbox.json/);
  assert.equal(await readFile(outbox, "utf8"), "{invalid");
});

test("defaults reason and time, enqueues with the notifier, and surfaces legacy I/O errors", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-edges-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const alert = createAlertRecord(
    {
      id: "inc-2",
      target: "svc",
      startedAt: "2026-12-01T00:00:00.000Z",
      endedAt: "",
      outcome: "unknown",
      evidence: {},
    },
    { severity: "critical", priority: "P0" },
  );
  assert.equal(alert.reason, "incident ended with unknown");
  assert.ok(Number.isFinite(Date.parse(alert.createdAt)));

  const notifier = createFileAlertNotifier(stateDir);
  await notifier.enqueue(alert);

  const alerts = await readPendingAlerts(stateDir);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.id, alert.id);

  const dirState = await mkdtemp(join(tmpdir(), "ioa-outbox-eisdir-"));
  t.after(() => rm(dirState, { recursive: true, force: true }));
  await mkdir(join(dirState, "alerts", "pending.jsonl"), { recursive: true });
  await assert.rejects(readPendingAlerts(dirState), { code: "EISDIR" });
});

test("concurrent outbox writers in separate processes preserve every alert", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-processes-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const notifier = createFileAlertNotifier(stateDir);
  const opened = createAlertRecord({
    id: "open", target: "a", startedAt: "", endedAt: "", outcome: "escalated", evidence: {},
  }, { severity: "high", priority: "P1" });
  const outbox = await notifier.enqueue(opened);
  const notifierUrl = new URL("../src/verification/notifier.ts", import.meta.url).href;
  const script = `
    import { createAlertRecord, enqueueAlert } from ${JSON.stringify(notifierUrl)};
    const [stateDir, target] = process.argv.slice(1);
    await Promise.all(Array.from({ length: 4 }, (_, index) => enqueueAlert(createAlertRecord({
      id: target + index, target, startedAt: "", endedAt: "", outcome: "escalated", evidence: {},
    }, { severity: "high", priority: "P1" }), stateDir)));
  `;
  const run = promisify(execFile);
  await Promise.all([
    ...["a", "b", "c"].map((target) => run(process.execPath, ["--input-type=module", "-e", script, stateDir, target])),
    notifier.resolve(opened.target, opened.incidentId),
  ]);
  const ids = (await readPendingAlerts(stateDir)).map((alert) => alert.incidentId).sort();
  assert.deepEqual(ids, ["a0", "a1", "a2", "a3", "b0", "b1", "b2", "b3", "c0", "c1", "c2", "c3"]);
  const alerts: unknown[] = JSON.parse(await readFile(outbox, "utf8"));
  assert.deepEqual(alerts[0], { ...opened, status: "resolved" });
});
