import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launchAgentService, renderLaunchAgent, validateReplacementConfig } from "../src/deploy/launch-agent.ts";
import { deploymentLockPath, deployWatch } from "../src/deploy/watch.ts";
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
  let abortAfterStart: AbortController | undefined;
  let checkSwitch = false;
  const service: WatchService = {
    manifestPath,
    render: async (settings) => JSON.stringify(settings),
    async isLoaded() {
      return child !== undefined && child.exitCode === null && child.signalCode === null;
    },
    async start() {
      assert.ok((await stat(join(stateDir, "logs"))).isDirectory());
      if (checkSwitch) {
        const args = [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "pause", "-t", "sample"];
        await assert.rejects(
          promisify(execFile)(process.execPath, args, { cwd: dir, env: { ...process.env, IOA_STATE_DIR: stateDir } }),
          { code: 2, stderr: /watch deployment is in progress/ },
        );
      }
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
      abortAfterStart?.abort(new Error("cancelled during activation"));
      abortAfterStart = undefined;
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
  checkSwitch = true;
  const second = await deploy();
  checkSwitch = false;
  await assert.rejects(access(deploymentLockPath(stateDir)), { code: "ENOENT" });
  assert.notEqual(second.configuration, first.configuration);
  assert.notEqual(second.watcher.pid, first.watcher.pid);
  assert.equal(second.watcher.targets[0]?.intervalMs, 15_000);
  const previousManifest = await readFile(manifestPath, "utf8");

  failNextStart = true;
  await writeFile(configPath, JSON.stringify(config(45_000)));
  await assert.rejects(deploy, /injected bootstrap failure.*Previous manifest and service state restored/);
  await assert.rejects(access(deploymentLockPath(stateDir)), { code: "ENOENT" });
  assert.equal(await readFile(manifestPath, "utf8"), previousManifest);
  await waitFor(async () => (await readWatchRuntime(stateDir)).watchers.some(
    (watcher) => watcher.status === "running" && watcher.configPath === second.configuration,
  ));
  assert.equal((await readdir(join(stateDir, "deployments"))).length, 2);

  const controller = new AbortController();
  abortAfterStart = controller;
  await assert.rejects(deployWatch({ configPath, stateDir, signal: controller.signal }, service),
    /cancelled during activation.*Previous manifest and service state restored/);
  assert.equal(await readFile(manifestPath, "utf8"), previousManifest);
  await waitFor(async () => (await readWatchRuntime(stateDir)).watchers.some(
    (watcher) => watcher.status === "running" && watcher.configPath === second.configuration,
  ));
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

test("failed first installation leaves no manifest or runnable snapshot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-first-install-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "candidate.json");
  const manifestPath = join(dir, "watch.plist");
  const stateDir = join(dir, "state");
  await writeFile(configPath, JSON.stringify(config(30_000)));
  let startCalls = 0;
  const service: WatchService = {
    manifestPath, isLoaded: async () => false, stop: async () => assert.fail("unexpected stop"),
    render: async () => { throw new Error("render failure"); },
    async start() { startCalls += 1; throw new Error("bootstrap failure"); },
  };
  const deploy = (driver = service) => deployWatch({ configPath, stateDir }, driver);
  await assert.rejects(deploy(), /render failure/);
  assert.equal(startCalls, 0);
  await assert.rejects(access(manifestPath), { code: "ENOENT" });
  await assert.rejects(deploy({ ...service, render: async () => "manifest" }), /bootstrap failure/);
  assert.equal(startCalls, 1);
  await assert.rejects(access(manifestPath), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(stateDir, "deployments")), []);
});

test("deploy rejects a non-regular manifest and an existing deployment lock", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-deploy-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "candidate.json");
  const manifestPath = join(dir, "watch.plist");
  const stateDir = join(dir, "state");
  await writeFile(configPath, JSON.stringify(config(30_000)));
  const unexpected = async (): Promise<never> => assert.fail("accessed service");
  const service: WatchService = { manifestPath, isLoaded: unexpected, render: unexpected, start: unexpected, stop: unexpected };
  const deploy = () => deployWatch({ configPath, stateDir }, service);
  await symlink(configPath, manifestPath);
  await assert.rejects(deploy(), /manifest must be a regular file/);
  await rm(manifestPath);
  await mkdir(manifestPath);
  await assert.rejects(deploy(), /manifest must be a regular file/);
  const lockPath = manifestPath + ".deploy.lock";
  await writeFile(lockPath, "another deployment");
  await assert.rejects(deploy(), /deployment is locked/);
  assert.equal(await readFile(lockPath, "utf8"), "another deployment");
  await assert.rejects(access(stateDir), { code: "ENOENT" });
});

test("lock cleanup failure preserves a deployment and rollback error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-deploy-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "candidate.json");
  const manifestPath = join(dir, "watch.plist");
  const stateDir = join(dir, "state");
  const lockPath = manifestPath + ".deploy.lock";
  await writeFile(manifestPath, "old manifest");
  await writeFile(configPath, JSON.stringify(config(30_000)));
  let loaded = true;
  let attempts = 0;
  const service: WatchService = {
    manifestPath, isLoaded: async () => loaded, render: async () => "new manifest",
    async stop() { loaded = false; },
    async start() {
      if (++attempts === 1) {
        const lock = JSON.parse(await readFile(lockPath, "utf8"));
        assert.equal(lock.pid, process.pid);
        await rm(lockPath);
        await mkdir(lockPath);
        throw new Error("primary failure");
      }
      throw new Error("rollback failure");
    },
  };
  await assert.rejects(deployWatch({ configPath, stateDir }, service), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /inspect deployment at/);
    assert.deepEqual(error.errors.map((cause: Error) => cause.message), ["primary failure", "rollback failure"]);
    return true;
  });
  assert.equal((await readdir(join(stateDir, "deployments"))).length, 1);
});

test("replacement validates the current CLI and requires a separate existing rollback config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-replacement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = join(dir, "old.json");
  const candidate = join(dir, "candidate.json");
  const alias = join(dir, "alias.json");
  const args = ["/opt/node", "/opt/ioa/src/cli.ts", "watch"];
  await writeFile(candidate, "{}");
  await assert.rejects(validateReplacementConfig([...args, "-c", "relative.json"], candidate), /absolute config path/);
  await assert.rejects(validateReplacementConfig([...args, "-c", old], candidate), /loaded watch config is missing.*Restore it/);
  await writeFile(old, "{}");
  await link(old, alias);
  await assert.rejects(validateReplacementConfig([...args, "-c", old], alias), /candidate separate/);
  await assert.rejects(validateReplacementConfig(["/opt/node", "/other/script.ts", "watch", "-c", old], candidate), /expected IOA watch arguments/);
  await validateReplacementConfig([...args, "--config=" + old, "--target", "original"], candidate);
  await validateReplacementConfig(["/opt/node", "/opt/ioa/src/cli.js", "watch", "--config", old], candidate);
});

test("launchd unload retries a replaced watcher and drains by process identity before bootstrap", async () => {
  const missing = Object.assign(new Error("not loaded"), { code: 113, stderr: 'Could not find service "test.watch"' });
  let pid = 101;
  let bootouts = 0;
  let bootstraps = 0;
  let replacementChecks = 0;
  let printsSinceUnload = 0;
  const service = launchAgentService("gui/501", "test.watch", "/tmp/watch.plist", {
    async launchctl([operation]) {
      if (operation === "print") {
        if (pid !== 0) return `  pid = ${pid}\n`;
        printsSinceUnload += 1;
        throw missing;
      }
      if (operation === "bootout") {
        if (++bootouts === 1) {
          pid = 202;
          throw new Error("watch replaced between inspection and bootout");
        }
        pid = 0;
        return "";
      }
      assert.equal(operation, "bootstrap");
      assert.ok(printsSinceUnload >= 2);
      assert.ok(replacementChecks > 1);
      if (++bootstraps === 1) throw Object.assign(new Error("unload still settling"), { code: 37 });
      return "";
    },
    async processStart(observed) {
      if (observed === 101) return bootouts === 0 ? "first watcher" : "reused PID";
      return "replacement watcher";
    },
    processExists(observed) {
      if (observed === 101) return true;
      return ++replacementChecks === 1;
    },
    pause: async () => {},
  });
  await service.stop();
  await service.start();
  assert.equal(bootouts, 2);
  assert.equal(bootstraps, 2);
});
