import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IncidentRecord } from "../src/types.ts";
import { createAlertRecord, enqueueAlert, readPendingAlerts } from "../src/verification/notifier.ts";

test("reads empty list when outbox file does not exist", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-empty-"));
  const alerts = await readPendingAlerts(stateDir);
  assert.deepEqual(alerts, []);
});

test("enqueues pending alerts offline and ignores malformed trailing lines", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-outbox-"));
  const incident: IncidentRecord = {
    id: "inc-1",
    target: "proxy-svc",
    startedAt: "2026-11-30T00:00:00.000Z",
    endedAt: "2026-11-30T00:00:01.000Z",
    outcome: "escalated",
    evidence: { reason: "verification failed after action" },
  };
  const alert = createAlertRecord(incident, { severity: "high", priority: "P1" });
  const file = await enqueueAlert(alert, stateDir);

  await writeFile(file, "{broken-line\n", { flag: "a", encoding: "utf8" });
  await writeFile(file, `${JSON.stringify({ ...alert, status: "sent" })}\n`, { flag: "a", encoding: "utf8" });
  await writeFile(file, `${JSON.stringify({ ...alert, severity: "urgent" })}\n`, { flag: "a", encoding: "utf8" });
  await writeFile(file, `${JSON.stringify({ id: "missing-fields" })}\n`, { flag: "a", encoding: "utf8" });

  const pending = await readPendingAlerts(stateDir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.id, alert.id);
  assert.equal(pending[0]?.incidentId, "inc-1");
  assert.equal(pending[0]?.severity, "high");
  assert.equal(pending[0]?.priority, "P1");
  assert.equal(pending[0]?.status, "pending");
});
