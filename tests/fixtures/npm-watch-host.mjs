import childProcess, { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const directory = process.env.IOA_PACKAGE_TEST_DIR;
if (!directory) throw new Error("the package test directory is required");
const serviceDirectory = process.env.IOA_PACKAGE_TEST_SERVICE_DIR ?? directory;
const launchAgent = pathToFileURL(join(directory, "prefix/lib/node_modules/intelligent-operations/dist/deploy/launch-agent.js")).href;
const execFile = childProcess.execFile;
const execFileAsync = promisify(execFile);
function guardLaunchctl(file) {
  if (file === "/bin/launchctl") throw new Error("package verification forbids native LaunchAgent operations");
}
childProcess.execFile = (file, ...args) => {
  guardLaunchctl(file);
  return execFile(file, ...args);
};
childProcess.execFile[promisify.custom] = (file, ...args) => {
  guardLaunchctl(file);
  return execFileAsync(file, ...args);
};
syncBuiltinESMExports();

registerHooks({
  load(url, context, nextLoad) {
    if (url !== launchAgent) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `
        import { renderLaunchAgent } from ${JSON.stringify(launchAgent + "?real")};
        import { makeTestService } from ${JSON.stringify(import.meta.url)};
        export const createLaunchAgentService = () => makeTestService(renderLaunchAgent);
      `,
    };
  },
});

export function makeTestService(renderLaunchAgent) {
  let settings;
  return {
    manifestPath: join(serviceDirectory, "test-watch.plist"),
    async render(input) {
      settings = input;
      return renderLaunchAgent({ ...input, nodePath: process.execPath, label: "test.ioa.package" });
    },
    async isLoaded() { return false; },
    async start() {
      const child = spawn(process.execPath, [settings.cliPath, "watch", "--config", settings.configPath], {
        cwd: dirname(dirname(settings.cliPath)), detached: true, stdio: "ignore",
        env: { ...process.env, NODE_OPTIONS: "", IOA_STATE_DIR: settings.stateDir },
      });
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      await writeFile(join(serviceDirectory, "test-watch.pid"), String(child.pid));
      child.unref();
    },
    async stop() {
      const pid = Number(await readFile(join(serviceDirectory, "test-watch.pid"), "utf8"));
      process.kill(pid, "SIGTERM");
    },
  };
}
