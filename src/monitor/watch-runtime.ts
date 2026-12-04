import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { TargetConfig } from "../types.ts";

const execFileAsync = promisify(execFile);
const HEARTBEAT_MS = 15_000;
// Tolerate a delayed write without treating an old snapshot as evidence of liveness.
const MAX_HEARTBEAT_AGE_MS = 3 * HEARTBEAT_MS;
const STOPPED_FILE = "last-stopped.json";

type WatchTarget = {
  target: string;
  probeKind: string;
  intervalMs: number;
  handler: string;
  authorized: boolean;
};

type WatchSnapshot = {
  configPath: string;
  configDigest?: string;
  pid: number;
  processStartedAt: string | null;
  startedAt: string;
  lastHeartbeatAt: string;
  stoppedAt?: string;
  targets: WatchTarget[];
};

type WatchStatus = "running" | "stopped" | "unknown";

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export async function readProcessStart(pid: number): Promise<string | null> {
  // A PID can be reused after a crash. Compare the process start time in a fixed locale.
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      timeout: 2000,
    });
    const fields = stdout.trim().match(/^(\S+)\s+(.+)$/);
    return fields === null || fields[1]?.startsWith("Z") ? null : fields[2] ?? null;
  } catch {
    return null;
  }
}

async function writeSnapshot(path: string, snapshot: WatchSnapshot): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(snapshot) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function startWatchRuntime(
  stateDir: string,
  configPath: string,
  targets: TargetConfig[],
  onError: (error: unknown) => void,
  configDigest?: string,
): Promise<() => Promise<void>> {
  const directory = join(stateDir, "watch");
  const activePath = join(directory, `${process.pid}.json`);
  const startedAt = new Date().toISOString();
  // Store selected startup settings only. Probe URLs and action argv can contain credentials.
  const snapshot: WatchSnapshot = {
    configPath: resolve(configPath),
    configDigest,
    pid: process.pid,
    processStartedAt: await readProcessStart(process.pid),
    startedAt,
    lastHeartbeatAt: startedAt,
    targets: targets.map((target) => ({
      target: target.name,
      probeKind: target.probe.kind ?? "http",
      intervalMs: target.probe.intervalMs ?? 30_000,
      handler: target.policy?.handler ?? "deterministic",
      authorized: target.recovery?.allowed === true,
    })),
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeSnapshot(activePath, snapshot);

  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending === undefined) {
      snapshot.lastHeartbeatAt = new Date().toISOString();
      pending = writeSnapshot(activePath, snapshot).catch(onError).finally(() => { pending = undefined; });
    }
  }, HEARTBEAT_MS);
  timer.unref();

  return async () => {
    clearInterval(timer);
    // Drain any in-flight heartbeat before replacing the active entry with a stop record.
    await pending;
    await writeSnapshot(join(directory, STOPPED_FILE), { ...snapshot, stoppedAt: new Date().toISOString() });
    await unlink(activePath);
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid watch snapshot");
  }
  return value as Record<string, unknown>;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseSnapshot(raw: string): WatchSnapshot {
  const { configPath, configDigest, pid, processStartedAt, startedAt, lastHeartbeatAt, stoppedAt, targets } =
    record(JSON.parse(raw) as unknown);
  if (
    typeof configPath !== "string" || !isAbsolute(configPath) ||
    (configDigest !== undefined && (typeof configDigest !== "string" || !/^[a-f0-9]{64}$/.test(configDigest))) ||
    typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 || pid > 2_147_483_647 ||
    (processStartedAt !== null && typeof processStartedAt !== "string") ||
    !isTimestamp(startedAt) || !isTimestamp(lastHeartbeatAt) ||
    (stoppedAt !== undefined && !isTimestamp(stoppedAt)) || !Array.isArray(targets)
  ) {
    throw new Error("invalid watch snapshot");
  }
  return {
    configPath, configDigest, pid, processStartedAt, startedAt, lastHeartbeatAt, stoppedAt,
    targets: targets.map((value: unknown) => {
      const { target, probeKind, intervalMs, handler, authorized } = record(value);
      if (typeof target !== "string" || typeof probeKind !== "string" ||
          typeof intervalMs !== "number" || !Number.isFinite(intervalMs) ||
          typeof handler !== "string" || typeof authorized !== "boolean") {
        throw new Error("invalid watch target summary");
      }
      return { target, probeKind, intervalMs, handler, authorized };
    }),
  };
}

async function snapshotStatus(snapshot: WatchSnapshot): Promise<WatchStatus> {
  if (snapshot.stoppedAt !== undefined) return "stopped";
  try {
    process.kill(snapshot.pid, 0);
  } catch (error) {
    return errorCode(error) === "ESRCH" ? "stopped" : "unknown";
  }

  const startedAt = await readProcessStart(snapshot.pid);
  if (startedAt === null || snapshot.processStartedAt === null) return "unknown";
  if (startedAt !== snapshot.processStartedAt) return "stopped";
  const age = Date.now() - Date.parse(snapshot.lastHeartbeatAt);
  // A future timestamp after a clock correction is also inconclusive.
  return age >= 0 && age <= MAX_HEARTBEAT_AGE_MS ? "running" : "unknown";
}

export async function inspectWatchRuntime(stateDir: string) {
  const directory = join(stateDir, "watch");
  let files: string[];
  const watchers: Array<WatchSnapshot & { status: WatchStatus }> = [];
  let unreadableSnapshots = 0;
  try {
    files = await readdir(directory);
  } catch (error) {
    return { status: "unknown", watchers, unreadableSnapshots: errorCode(error) === "ENOENT" ? 0 : 1 };
  }
  for (const file of files) {
    if (file !== STOPPED_FILE && !/^[1-9]\d*\.json$/.test(file)) continue;
    try {
      const snapshot = parseSnapshot(await readFile(join(directory, file), "utf8"));
      if (file !== STOPPED_FILE && file !== `${snapshot.pid}.json`) throw new Error("watch PID does not match snapshot name");
      if (file === STOPPED_FILE && snapshot.stoppedAt === undefined) throw new Error("watch stop time is missing");
      const status = await snapshotStatus(snapshot);
      watchers.push({ ...snapshot, status });
    } catch (error) {
      if (errorCode(error) !== "ENOENT") unreadableSnapshots += 1;
    }
  }
  watchers.sort((left, right) =>
    (right.stoppedAt ?? right.lastHeartbeatAt).localeCompare(left.stoppedAt ?? left.lastHeartbeatAt));
  const active = watchers.filter((watcher) => watcher.status !== "stopped");
  const status = active.some((watcher) => watcher.status === "running")
    ? "running"
    : active.length > 0 || unreadableSnapshots > 0 || watchers.length === 0 ? "unknown" : "stopped";
  return { status, watchers: active.length > 0 ? active : watchers.slice(0, 1), unreadableSnapshots };
}

export async function readWatchRuntime(stateDir: string) {
  const runtime = await inspectWatchRuntime(stateDir);
  return {
    ...runtime,
    watchers: runtime.watchers.map(({ processStartedAt: _identity, configDigest: _digest, ...summary }) => summary),
  };
}
