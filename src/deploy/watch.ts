import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile, rename } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../config.ts";
import { probe } from "../monitor/probe.ts";
import { readWatchRuntime } from "../monitor/watch-runtime.ts";

// The deployment transaction only needs to switch and inspect a watch service.
export type WatchService = {
  manifestPath: string;
  render(settings: { cliPath: string; configPath: string; stateDir: string }): Promise<string>;
  isLoaded(): Promise<boolean>;
  checkReplacement?(candidate: string): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

type DeployOptions = {
  configPath: string;
  stateDir: string;
  probeTargets?: boolean;
  signal?: AbortSignal;
  readinessTimeoutMs?: number;
};

const sourceDir = fileURLToPath(new URL("../", import.meta.url));
const cliFile = `cli${extname(fileURLToPath(import.meta.url))}`;
const manifestSource = fileURLToPath(new URL("../../package.json", import.meta.url));
const deployTemplates = fileURLToPath(new URL("../../deploy/", import.meta.url));

export function deploymentLockPath(stateDir: string): string {
  return join(stateDir, "watch", "deployment.lock");
}

async function waitForConfig(stateDir: string, configPath: string, timeoutMs: number, signal?: AbortSignal) {
  const deadline = performance.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const runtime = await readWatchRuntime(stateDir);
    const watcher = runtime.watchers.find((entry) => entry.status === "running" && entry.configPath === configPath);
    if (watcher !== undefined) return watcher;
    await delay(250, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("watch did not report the staged configuration as running");
}

async function readPriorManifest(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile()) throw new Error("existing watch manifest must be a regular file");
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function deployWatch(options: DeployOptions, service: WatchService) {
  const { signal } = options;
  const candidate = resolve(options.configPath);
  const stateDir = resolve(options.stateDir);
  const raw = await readFile(candidate, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`config is not valid JSON: ${candidate}`);
  }
  const config = validateConfig(parsed);
  if (config.targets.length === 0) throw new Error("no targets configured for watch");
  if (options.probeTargets === true) {
    const failed: string[] = [];
    for (const target of config.targets) {
      signal?.throwIfAborted();
      const result = await probe(target, { signal });
      if (!result.ok) {
        const code = result.error?.match(/^(?:Error|TypeError): ([A-Z][A-Z0-9_]+)$/)?.[1];
        const reason = result.status !== undefined ? `status ${result.status}`
          : code ?? (result.indeterminate ? "health indeterminate" : "health check failed");
        failed.push(`${target.name} (${reason})`);
      }
    }
    if (failed.length > 0) throw new Error(`read-only preflight failed for: ${failed.join(", ")}`);
  }
  signal?.throwIfAborted();

  const deployDir = join(stateDir, "deployments");
  const manifestDir = dirname(service.manifestPath);
  await mkdir(manifestDir, { recursive: true, mode: 0o700 });
  const lockPath = service.manifestPath + ".deploy.lock";
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`watch deployment is locked: ${lockPath}`, { cause: error });
    throw error;
  });

  let generation: string | undefined;
  let retainGeneration = false;
  let operationFailed = false;
  const stagedManifest = service.manifestPath + `.${randomUUID()}.tmp`;
  const stateLockPath = deploymentLockPath(stateDir);
  let stateLock: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    const previous = await readPriorManifest(service.manifestPath);
    const wasLoaded = await service.isLoaded();
    if (wasLoaded && previous === undefined) {
      throw new Error("the loaded watch service has no manifest at the expected path");
    }
    if (wasLoaded) await service.checkReplacement?.(candidate);

    // Announce the transition in the same state directory that CLI discovery inspects.
    await mkdir(dirname(stateLockPath), { recursive: true, mode: 0o700 });
    stateLock = await open(stateLockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error(`watch deployment is locked: ${stateLockPath}`, { cause: error });
      throw error;
    });
    await mkdir(deployDir, { recursive: true, mode: 0o700 });
    await mkdir(join(stateDir, "logs"), { recursive: true, mode: 0o700 });
    generation = await mkdtemp(join(deployDir, "watch-"));
    const configPath = join(generation, "targets.json");
    const cliPath = join(generation, "src", cliFile);
    // The running snapshot stays stable when a checkout or candidate file changes.
    await cp(sourceDir, join(generation, "src"), { recursive: true });
    await cp(manifestSource, join(generation, "package.json"));
    await cp(deployTemplates, join(generation, "deploy"), { recursive: true });
    await writeFile(configPath, raw, { flag: "wx", mode: 0o600 });
    if (previous !== undefined) {
      await writeFile(join(generation, "previous-watch.plist"), previous, { flag: "wx", mode: 0o600 });
    }
    const manifest = await service.render({ cliPath, configPath, stateDir });
    await writeFile(stagedManifest, manifest, { flag: "wx", mode: 0o600 });
    signal?.throwIfAborted();

    let installed = false;
    try {
      if (wasLoaded) await service.stop();
      signal?.throwIfAborted();
      await rename(stagedManifest, service.manifestPath);
      installed = true;
      await service.start();
      const watcher = await waitForConfig(stateDir, configPath, options.readinessTimeoutMs ?? 45_000, signal);
      retainGeneration = true;
      return { configuration: configPath, stateDir, watcher };
    } catch (error) {
      try {
        if (installed && await service.isLoaded()) await service.stop();
        if (installed && previous === undefined) await rm(service.manifestPath, { force: true });
        if (installed && previous !== undefined) {
          await writeFile(stagedManifest, previous, { flag: "wx", mode: 0o600 });
          await rename(stagedManifest, service.manifestPath);
        }
        if (wasLoaded && !await service.isLoaded()) await service.start();
      } catch (rollbackError) {
        retainGeneration = true;
        throw new AggregateError([error, rollbackError],
          `deployment and rollback failed; inspect deployment at ${generation}`, { cause: rollbackError });
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`watch deployment failed: ${detail}. Previous manifest and service state restored.`, { cause: error });
    }
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    await rm(stagedManifest, { force: true }).catch(() => undefined);
    if (generation !== undefined && !retainGeneration) {
      await rm(generation, { recursive: true, force: true }).catch(() => undefined);
    }
    const stateClosed = stateLock === undefined ? [] : await Promise.allSettled([stateLock.close()]);
    const stateRemoved = stateLock === undefined ? [] : await Promise.allSettled([rm(stateLockPath, { force: true })]);
    const closed = await Promise.allSettled([lock.close()]);
    const removed = await Promise.allSettled([rm(lockPath, { force: true })]);
    const stateFailure = [...stateClosed, ...stateRemoved].find((result) => result.status === "rejected");
    const failure = stateFailure ?? [...closed, ...removed].find((result) => result.status === "rejected");
    if (!operationFailed && failure !== undefined) {
      const failedPath = stateFailure === undefined ? lockPath : stateLockPath;
      throw new Error(`watch deployment finished, but lock cleanup failed: ${failedPath}`, { cause: failure.reason });
    }
  }
}
