import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isCompositeCheckId, isLeafProbeKind, MAX_COMPOSITE_CHECKS } from "../config.ts";
import { defaultStateDir } from "../incidents/store.ts";
import type { IncidentOutcome, LifecycleState, TargetState } from "../types.ts";

export const DEFAULT_PAUSE_MS = 30 * 60_000;
export const MAX_PAUSE_MS = 120 * 60_000;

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

// A missing file can be acquired. Unreadable or invalid ownership must remain busy.
async function readLock(lockPath: string): Promise<LockPayload | null | undefined> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload> | null;
    if (typeof parsed?.pid !== "number" || !Number.isInteger(parsed.pid) ||
        parsed.pid <= 0 || parsed.pid > 0x7fff_ffff ||
        typeof parsed.token !== "string" || parsed.token.length === 0 ||
        typeof parsed.acquiredAt !== "string" || !Number.isFinite(Date.parse(parsed.acquiredAt))) {
      return undefined;
    }
    return { pid: parsed.pid, token: parsed.token, acquiredAt: parsed.acquiredAt };
  } catch (error) {
    return isEnoent(error) ? null : undefined;
  }
}

function ownerHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only ESRCH proves the PID is absent. EPERM and possible PID reuse stay busy.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function newLockPayload(): LockPayload {
  return { pid: process.pid, token: randomUUID(), acquiredAt: new Date().toISOString() };
}

async function tryCreateLock(lockPath: string, payload: LockPayload): Promise<boolean> {
  const staged = `${lockPath}.${payload.token}.tmp`;
  const handle = await open(staged, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(payload), "utf8");
    } finally {
      await handle.close();
    }
    // Publish the complete owner record without replacing an existing holder.
    try {
      await link(staged, lockPath);
      return true;
    } catch (error) {
      if (isEexist(error)) return false;
      throw error;
    }
  } finally {
    await unlink(staged).catch(() => undefined);
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  if ((await readLock(lockPath))?.token === token) {
    await unlink(lockPath).catch(() => undefined);
  }
}

/**
 * Per-target exclusive file lock. Automatic takeover requires a confirmed
 * missing owner PID. A live or ambiguous PID is never reclaimed by age.
 */
export async function acquireTargetLock(
  targetName: string,
  stateDir = defaultStateDir(),
): Promise<TargetLock | null> {
  await mkdir(stateDirectory(stateDir), { recursive: true });
  const lockPath = lockFilePath(targetName, stateDir);
  const payload = newLockPayload();
  let acquired = await tryCreateLock(lockPath, payload);
  if (!acquired) {
    const snapshot = await readLock(lockPath);
    if (snapshot === null) {
      acquired = await tryCreateLock(lockPath, payload);
    } else if (snapshot !== undefined && ownerHasExited(snapshot.pid)) {
      const reapPath = `${lockPath}.reap`;
      const guard = newLockPayload();
      // An abandoned guard requires operator inspection. Unlinking it from
      // competing reclaimers could delete a newly installed guard.
      if (await tryCreateLock(reapPath, guard)) {
        try {
          const current = await readLock(lockPath);
          if (current?.token === snapshot.token &&
              current.pid === snapshot.pid && ownerHasExited(current.pid)) {
            await unlink(lockPath).catch((error: unknown) => {
              if (!isEnoent(error)) throw error;
            });
            acquired = await tryCreateLock(lockPath, payload);
          } else if (current === null) {
            acquired = await tryCreateLock(lockPath, payload);
          }
        } finally {
          await releaseLock(reapPath, guard.token);
        }
      }
    }
  }

  if (!acquired) return null;

  let releasing: Promise<void> | undefined;
  return {
    release() {
      // Concurrent releases of one handle must not unlink a subsequent holder.
      releasing ??= releaseLock(lockPath, payload.token);
      return releasing;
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

  const lock = await acquireTargetLock(target, stateDir);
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
