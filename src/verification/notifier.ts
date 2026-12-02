import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultStateDir } from "../incidents/store.ts";
import { acquireTargetLock } from "../supervisor/state.ts";
import type { AlertNotifier, AlertRecord, IncidentOutcome, IncidentRecord, Priority, Severity } from "../types.ts";

const VALID_SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low", "info"]);
const VALID_PRIORITIES = new Set<Priority>(["P0", "P1", "P2", "P3", "P4"]);
const VALID_OUTCOMES = new Set<IncidentOutcome>([
  "healthy", "stopped", "recovered", "resolved_externally", "escalated", "unknown",
]);
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 25;

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function isValidAlertRecord(value: unknown): value is AlertRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AlertRecord>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.incidentId === "string" &&
    typeof candidate.target === "string" &&
    typeof candidate.severity === "string" &&
    VALID_SEVERITIES.has(candidate.severity as Severity) &&
    typeof candidate.priority === "string" &&
    VALID_PRIORITIES.has(candidate.priority as Priority) &&
    typeof candidate.outcome === "string" &&
    VALID_OUTCOMES.has(candidate.outcome as IncidentOutcome) &&
    typeof candidate.reason === "string" &&
    typeof candidate.createdAt === "string" &&
    (candidate.status === "pending" || candidate.status === "resolved" || candidate.status === "sent")
  );
}

export function createAlertRecord(
  record: IncidentRecord,
  meta: { severity: Severity; priority: Priority; incidentId?: string },
): AlertRecord {
  return {
    id: randomUUID(),
    incidentId: meta.incidentId ?? record.id,
    target: record.target,
    severity: meta.severity,
    priority: meta.priority,
    outcome: record.outcome,
    reason: record.evidence.reason ?? `incident ended with ${record.outcome}`,
    createdAt: record.endedAt || new Date().toISOString(),
    status: "pending",
  };
}

async function readLegacyAlerts(dir: string): Promise<AlertRecord[]> {
  let raw: string;
  try {
    raw = await readFile(join(dir, "pending.jsonl"), "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }

  const alerts: AlertRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidAlertRecord(parsed) && parsed.status === "pending") {
        alerts.push(parsed);
      }
    } catch {
      // Preserve legacy tolerance for malformed or truncated JSONL lines.
    }
  }
  return alerts;
}

async function readOutbox(dir: string): Promise<AlertRecord[]> {
  let raw: string;
  try {
    raw = await readFile(join(dir, "outbox.json"), "utf8");
  } catch (error) {
    if (isEnoent(error)) return readLegacyAlerts(dir);
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid alerts/outbox.json");
  }
  // Falling back after corruption could make resolved legacy alerts pending again.
  if (!Array.isArray(parsed) || !parsed.every(isValidAlertRecord)) {
    throw new Error("invalid alerts/outbox.json");
  }
  return parsed;
}

async function updateOutbox(
  stateDir: string,
  update: (alerts: AlertRecord[]) => boolean,
): Promise<string> {
  const dir = join(stateDir, "alerts");
  // Keep the shared outbox lock separate from per-target recovery locks.
  const deadline = performance.now() + LOCK_WAIT_MS;
  let lock = await acquireTargetLock("outbox", dir);
  while (lock === null && performance.now() < deadline) {
    await sleep(LOCK_RETRY_MS);
    lock = await acquireTargetLock("outbox", dir);
  }
  if (lock === null) throw new Error("alerts/outbox.json is locked");

  const file = join(dir, "outbox.json");
  try {
    const alerts = await readOutbox(dir);
    if (update(alerts)) {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, `${JSON.stringify(alerts)}\n`, { flag: "wx", mode: 0o600 });
        await rename(tmp, file);
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
    }
    return file;
  } finally {
    await lock.release();
  }
}

export async function enqueueAlert(alert: AlertRecord, stateDir = defaultStateDir()): Promise<string> {
  if (!isValidAlertRecord(alert) || alert.status !== "pending") {
    throw new Error("outbox enqueue requires a valid pending alert");
  }
  return updateOutbox(stateDir, (alerts) => {
    alerts.push(alert);
    return true;
  });
}

export async function readPendingAlerts(stateDir = defaultStateDir()): Promise<AlertRecord[]> {
  return (await readOutbox(join(stateDir, "alerts"))).filter((alert) => alert.status === "pending");
}

export function createFileAlertNotifier(stateDir = defaultStateDir()): Required<AlertNotifier> {
  return {
    enqueue(alert: AlertRecord): Promise<string> {
      return enqueueAlert(alert, stateDir);
    },
    async resolve(target, incidentId) {
      await updateOutbox(stateDir, (alerts) => {
        let changed = false;
        for (const alert of alerts) {
          if (alert.status === "pending" && alert.target === target && alert.incidentId === incidentId) {
            alert.status = "resolved";
            changed = true;
          }
        }
        return changed;
      });
    },
  };
}
