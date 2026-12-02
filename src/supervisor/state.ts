import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isCompositeCheckId, isLeafProbeKind, MAX_COMPOSITE_CHECKS } from "../config.ts";
import { defaultStateDir } from "../incidents/store.ts";
import type { IncidentOutcome, LifecycleState, TargetState } from "../types.ts";

export const DEFAULT_STALE_LOCK_MS = 120_000;
export const DEFAULT_PAUSE_MS = 30 * 60_000;
export const MAX_PAUSE_MS = 120 * 60_000;
const REAP_LOCK_STALE_MS = 10_000;

const VALID_LIFECYCLES = new Set<LifecycleState>([
  "idle",
  "suspected",
  "routing",
  "executing",
  "verifying",
  "cooldown",
  "escalated",
]);

const VALID_OUTCOMES = new Set<IncidentOutcome>([
  "healthy",
  "stopped",
  "recovered",
  "escalated",
  "unknown",
]);

export type TargetLock = {
  release(): Promise<void>;
};

type LockPayload = {
  pid: number;
  token: string;
  acquiredAt: string;
};

type LockSnapshot = {
  token?: string;
  ageMs: number;
};

function targetKey(targetName: string): string {
  // The readable slug can collide after normalization or truncation. Hash the full name.
  const slug = targetName.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "target";
  const hash = createHash("sha256").update(targetName).digest("hex").slice(0, 12);
  return `${slug.slice(0, 32)}-${hash}`;
}

function stateDirectory(stateDir: string): string {
  return join(stateDir, "state");
}

function stateFilePath(targetName: string, stateDir: string): string {
  return join(stateDirectory(stateDir), `${targetKey(targetName)}.json`);
}

function lockFilePath(targetName: string, stateDir: string): string {
  return join(stateDirectory(stateDir), `${targetKey(targetName)}.lock`);
}

function isEnoent(error: unknown): boolean {
  return (error as { code?: unknown }).code === "ENOENT";
}

function isEexist(error: unknown): boolean {
  return (error as { code?: unknown }).code === "EEXIST";
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isProbeVerdict(value: unknown): boolean {
  return value === "healthy" || value === "unhealthy" || value === "indeterminate";
}

function isObservationTime(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isCompositeEvidence(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { mode, verdict, at, checks } = value as Record<string, unknown>;
  if ((mode !== "all" && mode !== "any") || !isProbeVerdict(verdict) || !isObservationTime(at) ||
      !Array.isArray(checks) || checks.length < 2 || checks.length > MAX_COMPOSITE_CHECKS) return false;
  const ids = new Set<string>();
  return checks.every((check: unknown) => {
    if (typeof check !== "object" || check === null) return false;
    const { id, kind, verdict, at, status } = check as Record<string, unknown>;
    if (!isCompositeCheckId(id) || ids.has(id) || !isLeafProbeKind(kind) ||
        !isProbeVerdict(verdict) || !isObservationTime(at) ||
        (status !== undefined && !Number.isInteger(status))) return false;
    ids.add(id);
    return true;
  });
}

function isValidTargetState(value: unknown): value is TargetState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.target === "string" &&
    typeof candidate.lifecycle === "string" &&
    VALID_LIFECYCLES.has(candidate.lifecycle as LifecycleState) &&
    typeof candidate.consecutiveFailures === "number" &&
    Number.isInteger(candidate.consecutiveFailures) &&
    candidate.consecutiveFailures >= 0 &&
    Array.isArray(candidate.attemptTimestamps) &&
    candidate.attemptTimestamps.every((ts) => typeof ts === "string") &&
    isOptionalString(candidate.openIncidentId) &&
    isOptionalString(candidate.cooldownUntil) &&
    (candidate.pausedUntil === undefined ||
      (typeof candidate.pausedUntil === "string" && Number.isFinite(Date.parse(candidate.pausedUntil)))) &&
    isOptionalString(candidate.lastUnknownAt) &&
    isOptionalString(candidate.lastStartFailure) &&
    isOptionalString(candidate.lastProbeAt) &&
    (candidate.lastCompositeProbe === undefined || isCompositeEvidence(candidate.lastCompositeProbe)) &&
    isOptionalString(candidate.lastAlertedIncidentId) &&
    (candidate.lastAlertedOutcome === undefined ||
      candidate.lastAlertedOutcome === "escalated" ||
      candidate.lastAlertedOutcome === "unknown") &&
    (candidate.lastOutcome === undefined ||
      (typeof candidate.lastOutcome === "string" &&
        VALID_OUTCOMES.has(candidate.lastOutcome as IncidentOutcome))) &&
    typeof candidate.updatedAt === "string"
  );
}

export function initialTargetState(targetName: string, nowIso = new Date().toISOString()): TargetState {
  return {
    target: targetName,
    lifecycle: "idle",
    consecutiveFailures: 0,
    attemptTimestamps: [],
    updatedAt: nowIso,
  };
}

type TargetStateRead =
  | { status: "available"; state: TargetState }
  | { status: "missing" }
  | { status: "corrupt" | "unreadable"; error: unknown };

async function readStateFile(path: string, targetName?: string): Promise<TargetStateRead> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    return isEnoent(error) ? { status: "missing" } : { status: "unreadable", error };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (isValidTargetState(parsed) && (targetName === undefined || parsed.target === targetName)) {
      return { status: "available", state: parsed };
    }
  } catch {
    // Do not include raw JSON in diagnostics.
  }
  const subject = targetName === undefined ? "" : ` for target ${targetName}`;
  return { status: "corrupt", error: new Error(`invalid state file${subject}: ${path}`) };
}

export function readTargetState(targetName: string, stateDir = defaultStateDir()): Promise<TargetStateRead> {
  return readStateFile(stateFilePath(targetName, stateDir), targetName);
}

export async function loadTargetState(
  targetName: string,
  stateDir = defaultStateDir(),
  nowIso = new Date().toISOString(),
): Promise<TargetState> {
  const result = await readTargetState(targetName, stateDir);
  if (result.status === "available") return result.state;
  if (result.status === "missing") return initialTargetState(targetName, nowIso);
  // Do not reset guardrails after a state file is damaged or unreadable.
  throw result.error;
}

export async function saveTargetState(
  state: TargetState,
  stateDir = defaultStateDir(),
): Promise<string> {
  const dir = stateDirectory(stateDir);
  await mkdir(dir, { recursive: true });
  const targetPath = stateFilePath(state.target, stateDir);
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, targetPath); // Readers see a complete snapshot.
    return targetPath;
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function listTargetStates(stateDir = defaultStateDir()): Promise<TargetState[]> {
  const dir = stateDirectory(stateDir);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }

  const states: TargetState[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const result = await readStateFile(join(dir, entry));
    if (result.status === "available") states.push(result.state);
  }
  return states.sort((a, b) => a.target.localeCompare(b.target));
}

async function readLockSnapshot(lockPath: string, nowMs: number): Promise<LockSnapshot | null> {
  try {
    const raw = await readFile(lockPath, "utf8");
    try {
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      if (typeof parsed.acquiredAt === "string") {
        const parsedMs = Date.parse(parsed.acquiredAt);
        if (Number.isFinite(parsedMs)) {
          return {
            token: typeof parsed.token === "string" ? parsed.token : undefined,
            ageMs: Math.max(0, nowMs - parsedMs),
          };
        }
      }
    } catch {
      // Fall back to file mtime if payload is unreadable.
    }
    const info = await stat(lockPath);
    return { ageMs: Math.max(0, nowMs - info.mtimeMs) };
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    return { ageMs: 0 };
  }
}

async function tryCreateLock(lockPath: string, payload: LockPayload): Promise<boolean> {
  try {
    const handle = await open(lockPath, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(payload), "utf8");
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if (isEexist(error)) {
      return false;
    }
    throw error;
  }
}

async function acquireReapGuard(reapPath: string, nowMs: number): Promise<LockPayload | null> {
  const reapPayload: LockPayload = {
    pid: process.pid,
    token: randomUUID(),
    acquiredAt: new Date(nowMs).toISOString(),
  };
  if (await tryCreateLock(reapPath, reapPayload)) {
    return reapPayload;
  }
  const existing = await readLockSnapshot(reapPath, nowMs);
  if (existing !== null && existing.ageMs > REAP_LOCK_STALE_MS) {
    await unlink(reapPath).catch(() => undefined);
    if (await tryCreateLock(reapPath, reapPayload)) {
      return reapPayload;
    }
  }
  return null;
}

/**
 * Per-target exclusive file lock. Uses exclusive O_CREAT|O_EXCL creation,
 * serialized stale-lock reaping with token re-verification, and token-checked release.
 */
export async function acquireTargetLock(
  targetName: string,
  stateDir = defaultStateDir(),
  staleMs = DEFAULT_STALE_LOCK_MS,
  nowMs = Date.now(),
): Promise<TargetLock | null> {
  const dir = stateDirectory(stateDir);
  await mkdir(dir, { recursive: true });
  const lockPath = lockFilePath(targetName, stateDir);
  const payload: LockPayload = {
    pid: process.pid,
    token: randomUUID(),
    acquiredAt: new Date(nowMs).toISOString(),
  };

  // The stale threshold is an age heuristic. The reaper guard coordinates competing reclaimers.
  let acquired = await tryCreateLock(lockPath, payload);
  if (!acquired) {
    const snapshot = await readLockSnapshot(lockPath, nowMs);
    if (snapshot !== null && snapshot.ageMs > staleMs) {
      const reapPath = `${lockPath}.reap`;
      const reapGuard = await acquireReapGuard(reapPath, nowMs);
      if (reapGuard !== null) {
        try {
          const current = await readLockSnapshot(lockPath, nowMs);
          if (current === null) {
            acquired = await tryCreateLock(lockPath, payload);
          } else if (current.ageMs > staleMs && current.token === snapshot.token) {
            await unlink(lockPath).catch(() => undefined);
            acquired = await tryCreateLock(lockPath, payload);
          }
        } finally {
          try {
            const raw = await readFile(reapPath, "utf8");
            const parsed = JSON.parse(raw) as Partial<LockPayload>;
            if (parsed.token === reapGuard.token) {
              await unlink(reapPath).catch(() => undefined);
            }
          } catch {
            // Already gone.
          }
        }
      }
    }
  }

  if (!acquired) {
    return null;
  }

  return {
    async release(): Promise<void> {
      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<LockPayload>;
        if (parsed.token === payload.token) {
          await unlink(lockPath).catch(() => undefined);
        }
      } catch {
        // Already released or replaced.
      }
    },
  };
}

type PauseResult = { target: string } & (
  | { status: "paused"; pausedUntil: string }
  | { status: "busy" | "resumed" | "not_paused" }
);

/** Change only the maintenance marker under the same lock as target handling. */
export async function setTargetPause(
  target: string,
  ttlMs: number | null,
  stateDir = defaultStateDir(),
): Promise<PauseResult> {
  if (ttlMs !== null && (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_PAUSE_MS)) {
    throw new RangeError("invalid pause TTL");
  }

  // Age alone does not establish that an in-flight action has finished.
  const lock = await acquireTargetLock(target, stateDir, Infinity);
  if (lock === null) {
    return { target, status: "busy" };
  }

  try {
    const { pausedUntil, ...state } = await loadTargetState(target, stateDir);
    if (ttlMs === null && pausedUntil === undefined) {
      return { target, status: "not_paused" };
    }

    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    if (ttlMs === null) {
      await saveTargetState({ ...state, updatedAt }, stateDir);
      return { target, status: "resumed" };
    }

    const expiry = new Date(nowMs + ttlMs).toISOString();
    await saveTargetState({ ...state, pausedUntil: expiry, updatedAt }, stateDir);
    return { target, status: "paused", pausedUntil: expiry };
  } finally {
    await lock.release();
  }
}
