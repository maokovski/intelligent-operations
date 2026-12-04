import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { readProcessStart } from "../monitor/watch-runtime.ts";
import type { WatchService } from "./watch.ts";

export const WATCH_LABEL = "com.intelligent-operations.watch";

const execFileAsync = promisify(execFile);
const template = new URL("../../deploy/com.intelligent-operations.watch.plist.example", import.meta.url);
const POLL_MS = 100;
const DRAIN_TIMEOUT_MS = 30_000;

type LaunchAgentHost = {
  launchctl(args: string[]): Promise<string>;
  processStart(pid: number): Promise<string | null>;
  processExists(pid: number): boolean;
  pause(): Promise<unknown>;
};

const nativeHost: LaunchAgentHost = {
  async launchctl(args) {
    const { stdout } = await execFileAsync("/bin/launchctl", args, {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 45_000,
    });
    return stdout;
  },
  processStart: readProcessStart,
  processExists(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  },
  pause: () => delay(POLL_MS),
};

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function renderLaunchAgent({ label, nodePath, cliPath, configPath, stateDir }: {
  label: string;
  nodePath: string;
  cliPath: string;
  configPath: string;
  stateDir: string;
}): Promise<string> {
  const values: Record<string, string> = {
    [WATCH_LABEL]: label,
    "/path/to/node": nodePath,
    "/path/to/intelligent-operations/src/cli.ts": cliPath,
    "/path/to/config/targets.json": configPath,
    "/path/to/intelligent-operations": dirname(dirname(cliPath)),
    "/path/to/state/intelligent-operations": stateDir,
  };
  return (await readFile(template, "utf8")).replace(
    /com\.intelligent-operations\.watch|\/path\/to\/(?:intelligent-operations\/src\/cli\.ts|intelligent-operations|config\/targets\.json|state\/intelligent-operations|node)/g,
    (placeholder) => xml(values[placeholder] ?? placeholder),
  );
}

export async function validateReplacementConfig(args: unknown, candidate: string): Promise<void> {
  if (!Array.isArray(args) || !args.every((value) => typeof value === "string") ||
      args[2] !== "watch" || !isAbsolute(args[0] ?? "") ||
      !isAbsolute(args[1] ?? "") || !["cli.ts", "cli.js"].includes(basename(args[1] ?? ""))) {
    throw new Error("the loaded LaunchAgent does not have the expected IOA watch arguments");
  }
  const { values } = parseArgs({
    args: args.slice(3),
    options: {
      config: { type: "string", short: "c" },
      target: { type: "string", short: "t" },
      "all-records": { type: "boolean" },
    },
  });
  const oldConfig = values.config;
  if (oldConfig === undefined || !isAbsolute(oldConfig)) {
    throw new Error("the loaded watch service must use an explicit absolute config path for rollback");
  }
  // Rollback needs the old input file even when adopting a manually installed LaunchAgent.
  const oldFile = await stat(oldConfig).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new Error(`the loaded watch config is missing: ${oldConfig}. Restore it before deploying.`, { cause: error });
    }
    throw error;
  });
  if (!oldFile.isFile()) throw new Error("the loaded watch config must be a regular file for rollback");
  const newFile = await stat(candidate);
  if (oldFile.dev === newFile.dev && oldFile.ino === newFile.ino) {
    throw new Error("deploy from a candidate separate from the currently loaded config");
  }
}

export function createLaunchAgentService(
  label = WATCH_LABEL,
  manifestPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`),
): WatchService {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || uid === undefined || uid === 0) {
    throw new Error("deploy requires a logged-in macOS user");
  }
  return launchAgentService(`gui/${uid}`, label, manifestPath, nativeHost);
}

export function launchAgentService(
  domain: string,
  label: string,
  manifestPath: string,
  host: LaunchAgentHost,
): WatchService {
  const service = `${domain}/${label}`;
  const draining = new Map<number, string | null>();
  let replaced = false;

  const inspect = async (): Promise<string | undefined> => {
    try {
      return await host.launchctl(["print", service]);
    } catch (error) {
      const failure = error as { code?: unknown; stderr?: string };
      if (failure.code === 113 && failure.stderr?.includes(`Could not find service "${label}"`)) {
        return undefined;
      }
      throw error;
    }
  };

  const observe = async () => {
    const snapshot = await inspect();
    if (snapshot === undefined) return undefined;
    const pid = Number(snapshot.match(/^\s*pid = (\d+)$/m)?.[1]);
    let identity: string | null = null;
    if (Number.isSafeInteger(pid) && pid > 0) {
      identity = await host.processStart(pid);
      draining.set(pid, identity ?? draining.get(pid) ?? null);
    }
    return { pid, identity };
  };

  const waitForUnload = async () => {
    const deadline = performance.now() + DRAIN_TIMEOUT_MS;
    let absent = false;
    do {
      if (await observe() === undefined) {
        if (absent) return;
        absent = true;
      } else {
        absent = false;
      }
      await host.pause();
    } while (performance.now() < deadline);
    throw new Error("the previous watch service did not unload before the deadline");
  };

  const waitForExit = async () => {
    // A rollback must also wait for a watcher handling SIGTERM to finish.
    const deadline = performance.now() + DRAIN_TIMEOUT_MS;
    while (draining.size > 0) {
      for (const [pid, initial] of draining) {
        const current = await host.processStart(pid);
        if ((initial !== null && current !== null && current !== initial) || !host.processExists(pid)) {
          draining.delete(pid);
        }
      }
      if (draining.size === 0) return;
      if (performance.now() >= deadline) {
        throw new Error("the previous watch process did not stop before the deadline");
      }
      await host.pause();
    }
  };

  return {
    manifestPath,
    render(settings) {
      return renderLaunchAgent({ ...settings, label, nodePath: process.execPath });
    },
    async isLoaded() {
      return (await inspect()) !== undefined;
    },
    async checkReplacement(candidate) {
      const { stdout } = await execFileAsync(
        "/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", manifestPath], { timeout: 2000 },
      );
      await validateReplacementConfig(JSON.parse(stdout), candidate);
    },
    async start() {
      await waitForExit();
      try {
        await host.launchctl(["bootstrap", domain, manifestPath]);
      } catch (error) {
        const failure = error as { code?: unknown; stderr?: string };
        const busy = failure.code === 17 || failure.code === 37 ||
          /service already loaded|operation already in progress/i.test(failure.stderr ?? "");
        if (!replaced || !busy || await inspect() !== undefined) throw error;
        await waitForUnload();
        await waitForExit();
        await host.launchctl(["bootstrap", domain, manifestPath]);
      }
    },
    async stop() {
      let observed = await observe();
      if (observed === undefined) return;
      replaced = true;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // launchd can replace the PID while the unload command is in flight.
        const bootout = host.launchctl(["bootout", service]).then(
          () => ({ ok: true } as const), (error: unknown) => ({ ok: false, error } as const),
        );
        let result = await Promise.race([bootout, host.pause().then(() => undefined)]);
        while (result === undefined) {
          try {
            await observe();
          } catch {
            // Await the native operation before deciding whether recovery can proceed.
            result = await bootout;
            break;
          }
          result = await Promise.race([bootout, host.pause().then(() => undefined)]);
        }
        if (result.ok) break;
        const current = await observe();
        if (current === undefined) break;
        if (attempt > 0 || (Object.is(current.pid, observed.pid) && current.identity === observed.identity)) {
          throw result.error;
        }
        observed = current;
      }
      await waitForUnload();
      await waitForExit();
    },
  };
}
