import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultStateDir } from "../incidents/store.ts";
import type { TargetState } from "../types.ts";

const DEFAULT_STALE_LOCK_MS = 120_000;

export type TargetLock = {
  release(): Promise<void>;
};

type LockPayload = {
  pid: number;
  token: string;
  acquiredAt: string;
};

function targetKey(targetName: string): string {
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

function isValidTargetState(value: unknown): value is TargetState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<TargetState>;
  return (
    typeof candidate.target === "string" &&
    typeof candidate.lifecycle === "string" &&
    typeof candidate.consecutiveFailures === "number" &&
    Array.isArray(candidate.attemptTimestamps) &&
    candidate.attemptTimestamps.every((ts) => typeof ts === "string") &&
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

export async function loadTargetState(
  targetName: string,
  stateDir = defaultStateDir(),
  nowIso = new Date().toISOString(),
): Promise<TargetState> {
  const path = stateFilePath(targetName, stateDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return initialTargetState(targetName, nowIso);
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isValidTargetState(parsed) || parsed.target !== targetName) {
    throw new Error(`invalid state file for target ${targetName}: ${path}`);
  }
  return parsed;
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
    await rename(tmpPath, targetPath);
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
    try {
      const raw = await readFile(join(dir, entry), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isValidTargetState(parsed)) {
        states.push(parsed);
      }
    } catch {
      // Ignore unreadable or partially removed entries when listing status.
    }
  }
  return states.sort((a, b) => a.target.localeCompare(b.target));
}

async function readLockAgeMs(lockPath: string, nowMs: number): Promise<number | null> {
  try {
    const raw = await readFile(lockPath, "utf8");
    try {
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      if (typeof parsed.acquiredAt === "string") {
        const parsedMs = Date.parse(parsed.acquiredAt);
        if (Number.isFinite(parsedMs)) {
          return Math.max(0, nowMs - parsedMs);
        }
      }
    } catch {
      // Fall back to file mtime if payload is unreadable.
    }
    const info = await stat(lockPath);
    return Math.max(0, nowMs - info.mtimeMs);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    return 0;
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

/**
 * Per-target exclusive file lock. Uses exclusive O_CREAT|O_EXCL creation and
 * token-checked release so stale lock recovery cannot unlink a newer holder's lock.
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

  let acquired = await tryCreateLock(lockPath, payload);
  if (!acquired) {
    const ageMs = await readLockAgeMs(lockPath, nowMs);
    if (ageMs !== null && ageMs > staleMs) {
      await unlink(lockPath).catch(() => undefined);
      acquired = await tryCreateLock(lockPath, payload);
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
