import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { WatchService } from "./watch.ts";

export const WATCH_LABEL = "com.intelligent-operations.watch";

const execFileAsync = promisify(execFile);
const template = new URL("../../deploy/com.intelligent-operations.watch.plist.example", import.meta.url);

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

export function createLaunchAgentService(
  label = WATCH_LABEL,
  manifestPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`),
): WatchService {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || uid === undefined || uid === 0) {
    throw new Error("deploy requires a logged-in macOS user");
  }
  const domain = `gui/${uid}`;
  const service = `${domain}/${label}`;
  const launchctl = (args: string[]) => execFileAsync("/bin/launchctl", args, { timeout: 45_000 });
  let drainingPid: number | undefined;

  const inspect = async (): Promise<string | undefined> => {
    try {
      return (await launchctl(["print", service])).stdout;
    } catch (error) {
      const failure = error as { code?: unknown; stderr?: string };
      if (failure.code === 113 && failure.stderr?.includes(`Could not find service "${label}"`)) {
        return undefined;
      }
      throw error;
    }
  };

  const waitForExit = async () => {
    if (drainingPid === undefined) return;
    // A rollback must also wait for a watcher handling SIGTERM to finish.
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      try {
        process.kill(drainingPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        drainingPid = undefined;
        return;
      }
      await delay(100);
    }
    throw new Error("the previous watch process did not stop before the deadline");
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
      const args: unknown = JSON.parse(stdout);
      if (!Array.isArray(args) || args[2] !== "watch") {
        throw new Error("the loaded LaunchAgent does not have the expected IOA watch arguments");
      }
      const configFlag = args.findIndex((argument) => argument === "--config" || argument === "-c");
      const oldConfig: unknown = configFlag >= 0 ? args[configFlag + 1] : undefined;
      if (typeof oldConfig !== "string" || !isAbsolute(oldConfig)) {
        throw new Error("the loaded watch service must use an explicit absolute config path for rollback");
      }
      // Rollback needs the old input file even when adopting a manually installed LaunchAgent.
      const [oldFile, newFile] = await Promise.all([stat(oldConfig), stat(candidate)]);
      if (oldFile.dev === newFile.dev && oldFile.ino === newFile.ino) {
        throw new Error("deploy from a candidate separate from the currently loaded config");
      }
    },
    async start() {
      await waitForExit();
      await launchctl(["bootstrap", domain, manifestPath]);
    },
    async stop() {
      const snapshot = await inspect();
      if (snapshot === undefined) return;
      const pid = Number(snapshot.match(/^\s*pid = (\d+)$/m)?.[1]);
      if (Number.isSafeInteger(pid) && pid > 0) drainingPid = pid;
      await launchctl(["bootout", service]);
      await waitForExit();
    },
  };
}
