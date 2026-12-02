import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderLaunchAgent } from "../src/deploy/launch-agent.ts";
import { deployWatch } from "../src/deploy/watch.ts";
import type { WatchService } from "../src/deploy/watch.ts";
import { readWatchRuntime } from "../src/monitor/watch-runtime.ts";
import { waitFor } from "./helpers.ts";

function config(intervalMs: number) {
  return { targets: [{
    name: "sample",
    probe: { url: "http://127.0.0.1:9", intervalMs },
    policy: { handler: "observe" },
  }] };
}

test("the LaunchAgent template escapes paths and fills runtime placeholders", async () => {
  const manifest = await renderLaunchAgent({
    label: "com.example.watch", nodePath: "/opt/Node & tools/node",
    cliPath: "/opt/IOA <release>/src/cli.ts", configPath: "/opt/Configs & plans/targets.json",
    stateDir: "/opt/State <active>",
  });
  for (const value of [
    "com.example.watch", "/opt/Node &amp; tools/node", "/opt/IOA &lt;release&gt;/src/cli.ts",
    "/opt/Configs &amp; plans/targets.json", "/opt/IOA &lt;release&gt;", "/opt/State &lt;active&gt;",
    "/opt/State &lt;active&gt;/logs/watch.out.log", "/opt/State &lt;active&gt;/logs/watch.err.log",
  ]) {
    assert.ok(manifest.includes(`<string>${value}</string>`), value);
  }
  assert.doesNotMatch(manifest, /\/path\/to\/|com\.intelligent-operations\.watch/);
});

test("deploy installs and updates frozen snapshots, then rolls back a failed update", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-deploy-"));
  const stateDir = join(dir, "io state");
  const configPath = join(dir, "candidate.json");
  const manifestPath = join(dir, "agents", "watch.plist");
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<void> | undefined;
  let failNextStart = false;
  const service: WatchService = {
    manifestPath,
    render: async (settings) => JSON.stringify(settings),
    async isLoaded() {
      return child !== undefined && child.exitCode === null && child.signalCode === null;
    },
    async start() {
      assert.ok((await stat(join(stateDir, "logs"))).isDirectory());
      if (failNextStart) {
        failNextStart = false;
        throw new Error("injected bootstrap failure");
      }
      const { cliPath, configPath } = JSON.parse(await readFile(manifestPath, "utf8"));
      child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
        env: { ...process.env, IOA_STATE_DIR: stateDir },
        stdio: "ignore",
      });
      closed = new Promise((resolve) => child?.once("close", () => resolve()));
    },
    async stop() {
      child?.kill("SIGTERM");
      await closed;
    },
  };
  t.after(async () => {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const deploy = () => deployWatch({ configPath, stateDir, readinessTimeoutMs: 5000 }, service);

  await writeFile(configPath, JSON.stringify(config(30_000)));
  const first = await deploy();
  assert.equal(first.watcher.targets[0]?.intervalMs, 30_000);
  assert.equal((await stat(first.configuration)).mode & 0o777, 0o600);

  await writeFile(configPath, JSON.stringify(config(15_000)));
  assert.deepEqual(JSON.parse(await readFile(first.configuration, "utf8")), config(30_000));
  const second = await deploy();
  assert.notEqual(second.configuration, first.configuration);
  assert.notEqual(second.watcher.pid, first.watcher.pid);
  assert.equal(second.watcher.targets[0]?.intervalMs, 15_000);
  const previousManifest = await readFile(manifestPath, "utf8");

  failNextStart = true;
  await writeFile(configPath, JSON.stringify(config(45_000)));
  await assert.rejects(deploy, /injected bootstrap failure.*Previous manifest and service state restored/);
  assert.equal(await readFile(manifestPath, "utf8"), previousManifest);
  await waitFor(async () => (await readWatchRuntime(stateDir)).watchers.some(
    (watcher) => watcher.status === "running" && watcher.configPath === second.configuration,
  ));
  assert.equal((await readdir(join(stateDir, "deployments"))).length, 2);
});

test("deploy rejects invalid config and failed preflight before touching the watch service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-deploy-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "candidate.json");
  const stateDir = join(dir, "state");
  const manifestPath = join(dir, "agents", "watch.plist");
  const unexpected = async (): Promise<never> => assert.fail("preflight accessed the watch service");
  const service: WatchService = {
    manifestPath, isLoaded: unexpected, render: unexpected, start: unexpected, stop: unexpected,
  };
  const deploy = () => deployWatch({ configPath, stateDir, probeTargets: true }, service);
  await writeFile(configPath, "{}");
  await assert.rejects(deploy, /config\.targets/);
  await writeFile(configPath, JSON.stringify(config(30_000)));
  await assert.rejects(deploy, /read-only preflight failed for: sample/);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  await assert.rejects(access(manifestPath), { code: "ENOENT" });
});
