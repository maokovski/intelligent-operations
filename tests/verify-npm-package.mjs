// Run separately from npm run check. This exercises npm against an isolated prefix.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = await realpath(await mkdtemp(join(tmpdir(), "ioa-npm-")));
const prefix = join(directory, "prefix");
const checkout = join(directory, "checkout");
const work = join(directory, "work");
const stateDir = join(directory, "state");
const configPath = join(work, "candidate.json");
const ioa = join(prefix, "bin/ioa");
const env = { ...process.env, IOA_STATE_DIR: stateDir };
const npm = (args, cwd = checkout, extraEnv = {}) =>
  exec("npm", ["--offline", ...args], { cwd, env: { ...env, ...extraEnv }, timeout: 30_000 });
const run = (file, args, extraEnv = {}) =>
  exec(file, args, { cwd: work, env: { ...env, ...extraEnv }, timeout: 12_000 });
const uninstall = () => npm(["uninstall", "--global", "--prefix", prefix, "intelligent-operations"], work);
const pack = async () => {
  const { stdout } = await npm(["pack", "--json", "--pack-destination", directory]);
  const [metadata] = JSON.parse(stdout);
  const files = metadata.files.map(({ path }) => path);
  for (const required of ["dist/cli.js", "dist/deploy/watch.js", "deploy/com.intelligent-operations.watch.plist.example"]) {
    assert.ok(files.includes(required), required);
  }
  const publicFiles = new Set(["package.json", "README.md", "LICENSE", "config/targets.example.json",
    "deploy/com.intelligent-operations.watch.plist.example"]);
  assert.ok(files.every((path) => (/^dist\/.+\.js$/.test(path) || publicFiles.has(path))), files.join(", "));
  const readme = await readFile(join(checkout, "README.md"), "utf8");
  for (const [, path] of readme.matchAll(/\]\((\.[^#)\s]*)(?:#[^)]*)?\)/g)) {
    assert.ok(files.includes(posix.normalize(path)), `README link missing from package: ${path}`);
  }
  return join(directory, metadata.filename);
};
const install = (tarball) => npm(["install", "--global", "--prefix", prefix, "--omit=dev", tarball], work);

let stagedPid;
let restarted;
try {
  await mkdir(checkout);
  await mkdir(work);
  for (const name of ["src", "deploy", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json", "README.md", "LICENSE"]) {
    await cp(join(root, name), join(checkout, name), { recursive: true });
  }
  await mkdir(join(checkout, "config"));
  await cp(join(root, "config", "targets.example.json"), join(checkout, "config", "targets.example.json"));

  const manifestPath = join(checkout, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.dependencies ?? {}, {});
  await npm(["install"]);
  await npm(["run", "build"]);
  await npm(["link", "--omit=dev"], checkout, { npm_config_prefix: prefix });
  assert.equal((await run(ioa, ["--version"])).stdout.trim(), `ioa ${manifest.version}`);
  await uninstall();
  await assert.rejects(access(ioa), { code: "ENOENT" });
  console.log("PASS npm install, build, link, cross-directory invocation and link removal");

  const tarball = await pack();
  await install(tarball);
  // npm install must not create IOA state, including a deployment.
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  const candidate = JSON.stringify({ targets: [{ name: "sample", probe: { url: "http://127.0.0.1:9" }, policy: { handler: "observe" } }] });
  await writeFile(configPath, candidate);
  assert.match((await run(ioa, ["--help"])).stdout, /Usage: ioa/);
  assert.equal((await run(ioa, ["--version"])).stdout.trim(), `ioa ${manifest.version}`);
  assert.equal(JSON.parse((await run(ioa, ["validate", "-c", configPath])).stdout).valid, true);
  const firstStatus = JSON.parse((await run(ioa, ["status", "--json", "-c", configPath])).stdout);
  assert.equal(firstStatus.targets[0].target, "sample");
  assert.equal(firstStatus.targets[0].health.routine.status, "not-observed");
  assert.equal(firstStatus.runtime.status, "unknown");
  assert.match((await run(ioa, ["status", "--human", "-c", configPath])).stdout, /Health: not-observed/);
  assert.ok(JSON.parse((await run(ioa, ["tools", "--json"])).stdout).read.length > 0);
  assert.equal(JSON.parse((await run(ioa, ["list", "--json", "-c", configPath])).stdout).targets[0].name, "sample");
  assert.match((await run(ioa, ["incidents", "--human"])).stdout, /Returned 0 raw incident records/);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  console.log("PASS npm pack allowlist, tarball install, help, version, validate and status");

  const fixture = new URL("./fixtures/npm-watch-host.mjs", import.meta.url).href;
  const { stdout } = await run(ioa, ["deploy", "--config", configPath], {
    NODE_OPTIONS: `--import=${fixture}`, IOA_PACKAGE_TEST_DIR: directory,
  });
  const deployment = JSON.parse(stdout);
  stagedPid = deployment.watcher.pid;
  const stagedCli = join(dirname(deployment.configuration), "src", "cli.js");
  const plist = await readFile(join(directory, "test-watch.plist"), "utf8");
  assert.ok(plist.includes(stagedCli) && plist.includes(deployment.configuration));
  assert.equal(await readFile(deployment.configuration, "utf8"), candidate);

  const runtime = async () => JSON.parse((await run(process.execPath, [stagedCli, "status", "--runtime"])).stdout);
  assert.equal((await runtime()).watchers[0].pid, stagedPid);
  const readIncidents = async () => JSON.parse((await run(process.execPath, [stagedCli, "incidents"])).stdout);
  let incidents = await readIncidents();
  for (let attempt = 0; attempt < 50 && incidents.count === 0; attempt++) {
    await delay(100);
    incidents = await readIncidents();
  }
  assert.ok(incidents.count > 0);
  const watchedStatus = JSON.parse((await run(ioa, ["status", "--json"])).stdout);
  assert.equal(watchedStatus.targets[0].health.routine.observation.source, "watch");
  assert.equal(watchedStatus.runtime.watchers[0].pid, stagedPid);
  console.log("PASS installed ioa deploy, real template, staged JS Watch and incident persistence");

  const tty = "data:text/javascript," + encodeURIComponent('Object.defineProperty(process.stdout,"isTTY",{value:true})');
  for (const [name, flags, terminal] of [
    ["json", ["--json"], true], ["human", ["--human"], false], ["terminal", [], true],
  ]) {
    const serviceDir = join(directory, name);
    const serviceState = join(serviceDir, "state");
    const isolated = { IOA_STATE_DIR: serviceState };
    let pid;
    try {
      const { stdout: formatted } = await run(ioa, ["deploy", "-c", configPath, ...flags], {
        ...isolated,
        NODE_OPTIONS: `--import=${fixture}${terminal ? ` --import=${tty}` : ""}`,
        IOA_PACKAGE_TEST_DIR: directory,
        IOA_PACKAGE_TEST_SERVICE_DIR: serviceDir,
      });
      pid = Number(await readFile(join(serviceDir, "test-watch.pid"), "utf8"));
      const state = JSON.parse((await run(ioa, ["status", "--runtime", "--json"], isolated)).stdout);
      assert.equal(state.watchers.length, 1);
      assert.equal(state.watchers[0].pid, pid);
      assert.deepEqual(state.watchers[0].targets.map(({ target }) => target), ["sample"]);
      if (name === "json") assert.equal(JSON.parse(formatted).watcher.pid, pid);
      else assert.match(formatted, /Deployed configuration:[\s\S]*Watch running/);
    } finally {
      if (pid === undefined) {
        const staged = await readFile(join(serviceDir, "test-watch.pid"), "utf8").catch(() => "");
        if (staged) pid = Number(staged);
      }
      if (pid !== undefined) {
        process.kill(pid, "SIGTERM");
        const readStatus = async () => JSON.parse((await run(ioa, ["status", "--runtime", "--json"], isolated)).stdout);
        for (let attempt = 0; attempt < 50 && (await readStatus()).status !== "stopped"; attempt++) await delay(100);
        assert.equal((await readStatus()).status, "stopped");
      }
    }
  }
  console.log("PASS installed deploy formats, with one Watch instance per isolated invocation");

  const [major, minor, patch] = manifest.version.split(".").map(Number);
  const newVersion = `${major}.${minor}.${patch + 1}-package-test.1`;
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: newVersion }) + "\n");
  await install(await pack());
  assert.equal((await run(ioa, ["--version"])).stdout.trim(), `ioa ${newVersion}`);
  assert.equal((await runtime()).watchers[0].pid, stagedPid);
  assert.equal((await run(process.execPath, [stagedCli, "--version"])).stdout.trim(), `ioa ${manifest.version}`);

  await uninstall();
  await assert.rejects(access(ioa), { code: "ENOENT" });
  assert.equal((await runtime()).watchers[0].pid, stagedPid);
  assert.deepEqual(await readIncidents(), incidents);
  assert.equal(await readFile(configPath, "utf8"), candidate);
  assert.equal(await readFile(deployment.configuration, "utf8"), candidate);
  assert.equal(await readFile(join(directory, "test-watch.plist"), "utf8"), plist);

  process.kill(stagedPid, "SIGTERM");
  for (let attempt = 0; attempt < 50 && (await runtime()).status !== "stopped"; attempt++) await delay(100);
  assert.equal((await runtime()).status, "stopped");
  stagedPid = undefined;
  restarted = spawn(process.execPath, [stagedCli, "watch", "--config", deployment.configuration], { cwd: work, env, stdio: "ignore" });
  for (let attempt = 0; attempt < 50 && (await runtime()).status !== "running"; attempt++) await delay(100);
  assert.equal((await runtime()).watchers[0].pid, restarted.pid);
  console.log(`PASS tarball upgrade ${manifest.version} -> ${newVersion}, uninstall, data preservation and Watch restart`);
} finally {
  if (restarted?.exitCode === null && restarted.signalCode === null) {
    const closed = once(restarted, "close");
    restarted.kill("SIGTERM");
    await closed;
  }
  const pidFile = join(directory, "test-watch.pid");
  if (stagedPid === undefined && restarted === undefined) {
    const staged = await readFile(pidFile, "utf8").catch(() => "");
    if (staged) stagedPid = Number(staged);
  }
  if (stagedPid !== undefined) {
    try {
      process.kill(stagedPid, "SIGTERM");
      for (let attempt = 0; attempt < 50; attempt++) {
        await delay(100);
        try { process.kill(stagedPid, 0); } catch (error) { if (error.code === "ESRCH") break; throw error; }
      }
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  await rm(directory, { recursive: true, force: true });
}
