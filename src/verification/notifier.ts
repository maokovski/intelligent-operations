import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultStateDir } from "../incidents/store.ts";
import type { AlertNotifier, AlertRecord, IncidentOutcome, IncidentRecord, Priority, Severity } from "../types.ts";

const VALID_SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low", "info"]);
const VALID_PRIORITIES = new Set<Priority>(["P0", "P1", "P2", "P3", "P4"]);
const VALID_OUTCOMES = new Set<IncidentOutcome>(["healthy", "stopped", "recovered", "escalated", "unknown"]);

function alertsFilePath(stateDir: string): string {
  return join(stateDir, "alerts", "pending.jsonl");
}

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
    candidate.status === "pending"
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

/**
 * Offline-first alert outbox: persists pending alerts locally as JSONL so
 * notifications survive network outages and can be flushed once channels recover.
 */
export async function enqueueAlert(
  alert: AlertRecord,
  stateDir = defaultStateDir(),
): Promise<string> {
  const dir = join(stateDir, "alerts");
  await mkdir(dir, { recursive: true });
  const file = alertsFilePath(stateDir);
  await appendFile(file, `${JSON.stringify(alert)}\n`, { encoding: "utf8", mode: 0o600 });
  return file;
}

export async function readPendingAlerts(stateDir = defaultStateDir()): Promise<AlertRecord[]> {
  const file = alertsFilePath(stateDir);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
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
      if (isValidAlertRecord(parsed)) {
        alerts.push(parsed);
      }
    } catch {
      // Ignore malformed/truncated lines when reading outbox.
    }
  }
  return alerts;
}

export function createFileAlertNotifier(stateDir = defaultStateDir()): AlertNotifier {
  return {
    enqueue(alert: AlertRecord): Promise<string> {
      return enqueueAlert(alert, stateDir);
    },
  };
}
