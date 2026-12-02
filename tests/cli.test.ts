import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readRecentIncidents } from "../src/incidents/store.ts";
import { initialTargetState, loadTargetState, saveTargetState } from "../src/supervisor/state.ts";
import type { IncidentRecord } from "../src/types.ts";
import { createAlertRecord, enqueueAlert } from "../src/verification/notifier.ts";
import { freePort, waitFor } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
}

test("CLI validate and watch reject the same unknown field before creating state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-config-fields-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state-root");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const probe = { url: "http://127.0.0.1:9/health" };
  await writeFile(configPath, JSON.stringify({
    targets: [{ name: "fixture", probe, guardrails: { confirmFailuers: 3 } }],
  }));
  const results = await Promise.all([
    runCli(["validate", "-c", configPath, "--probe"], env),
    runCli(["watch", "-c", configPath], env),
  ]);
  const rejected = {
    code: 1, stdout: "", stderr: "targets[0].guardrails.confirmFailuers is an unknown field\n",
  };
  assert.deepEqual(results, [rejected, rejected]);
  await assert.rejects(access(stateDir), { code: "ENOENT" });

  const absentExecutable = join(dir, "restart-on-another-host");
  await writeFile(configPath, JSON.stringify({
    targets: [
      { name: "legacy", probe, recovery: { kind: "restart", allowed: false, command: "legacy" } },
      { name: "portable", probe, recovery: { kind: "restart", allowed: true, executable: absentExecutable, args: [] } },
    ],
  }));
  const accepted = await runCli(["validate", "-c", configPath], env);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout).targets.map(
    ({ probeKind, authorized }: { probeKind: string; authorized: boolean }) => [probeKind, authorized],
  ), [["http", false], ["http", true]]);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
});

test("CLI verifies a real preauthorized action against business readiness and keeps unresolved incidents open", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-verification-"));
  const marker = join(dir, "restart-ran");
  const configPath = join(dir, "targets.json");
  const observations: [string, boolean][] = [];
  let readiness: "ready" | "pending" | "unknown" = "ready";
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const started = existsSync(marker);
    observations.push([path, started]);
    if (path === "/live") {
      res.writeHead(started ? 200 : 503).end();
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(readiness === "unknown"
        ? { padding: "x".repeat(66_000) }
        : { ready: readiness === "ready" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(configPath, JSON.stringify({
    targets: [{
      name: "service",
      probe: { url: `${origin}/live` },
      recovery: {
        kind: "restart", allowed: true, executable: process.execPath,
        args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'ran')", marker],
      },
      verification: {
        attempts: 2, delayMs: 1,
        probe: {
          url: `${origin}/ready?token=verifier-fixture-value`,
          timeoutMs: 1500, jsonEquals: [{ path: ["ready"], equals: true }],
        },
      },
    }],
  }));

  const plan = await runCli(["validate", "-c", configPath]);
  assert.equal(plan.code, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).targets[0].verificationPlan, {
    probeKind: "http", timeoutMs: 1500, attempts: 2, delayMs: 1,
  });
  assert.doesNotMatch(plan.stdout, /verifier-fixture-value/);
  assert.deepEqual(observations, []);

  for (const [mode, outcome] of [
    ["ready", "recovered"], ["pending", "escalated"], ["unknown", "unknown"],
  ] as const) {
    readiness = mode;
    observations.length = 0;
    await rm(marker, { force: true });
    const stateDir = join(dir, mode);
    const env = { ...process.env, IOA_STATE_DIR: stateDir };
    const handle = () => runCli(["handle", "-c", configPath, "-t", "service"], env);
    const result = await handle();
    assert.equal(result.code, mode === "ready" ? 0 : 1, result.stderr);
    const record = JSON.parse(result.stdout) as IncidentRecord;
    assert.equal(record.outcome, outcome);
    assert.equal(record.evidence.initialProbe?.status, 503);
    assert.equal(record.evidence.action?.exitCode, 0);
    assert.equal(record.evidence.verification?.ok, mode === "ready");
    const expectedObservations = mode === "ready" ? 1 : 2;
    assert.equal(record.evidence.verification?.attempts, expectedObservations);
    assert.deepEqual(observations, [
      ["/live", false], ...Array.from({ length: expectedObservations }, () => ["/ready", true]),
    ]);

    if (mode !== "ready") {
      const before = await loadTargetState("service", stateDir);
      assert.equal(before.openIncidentId, record.id);
      assert.equal(before.lastUnknownAt !== undefined, mode === "unknown");

      observations.length = 0;
      readiness = "pending";
      const stillOpen = await handle();
      assert.equal(stillOpen.code, 0, stillOpen.stderr);
      const stalled = JSON.parse(stillOpen.stdout) as IncidentRecord;
      assert.equal(stalled.outcome, "stopped");
      assert.equal(stalled.evidence.initialProbe?.ok, true);
      assert.equal(stalled.evidence.verification?.ok, false);
      assert.equal(stalled.evidence.action, undefined);
      assert.deepEqual(observations, [["/live", true], ["/ready", true]]);
      const after = await loadTargetState("service", stateDir);
      assert.equal(after.openIncidentId, before.openIncidentId);
      assert.equal(after.lastUnknownAt, before.lastUnknownAt);
      assert.deepEqual(after.attemptTimestamps, before.attemptTimestamps);

      readiness = "ready";
      const closed = await handle();
      assert.equal(closed.code, 0, closed.stderr);
      const closure = JSON.parse(closed.stdout) as IncidentRecord;
      assert.equal(closure.outcome, "resolved_externally");
      assert.equal(closure.evidence.resolvedIncidentId, record.id);
      assert.equal(closure.evidence.verification?.ok, true);
      assert.equal((await loadTargetState("service", stateDir)).lastUnknownAt, undefined);
    }

    observations.length = 0;
    const healthy = await handle();
    assert.equal(healthy.code, 0, healthy.stderr);
    const heartbeat = JSON.parse(healthy.stdout) as IncidentRecord;
    assert.equal(heartbeat.outcome, "healthy");
    assert.equal(heartbeat.evidence.verification, undefined);
    assert.deepEqual(observations, [["/live", true]]);
    assert.equal(await readFile(marker, "utf8"), "ran");
  }
});

test("CLI status distinguishes missing, corrupt, and unreadable state without permitting recovery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-state-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state-root");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const marker = join(dir, "recovery-ran");
  const probe = { url: `http://127.0.0.1:${await freePort()}/health` };
  const names = ["healthy", "never-probed", "corrupt", "unreadable", "wrong-target"];
  await writeFile(configPath, JSON.stringify({
    targets: names.map((name) => ({
      name, probe,
      ...(name === "corrupt" ? {
        recovery: {
          kind: "restart", allowed: true, executable: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
        },
      } : {}),
    })),
  }));

  await saveTargetState({ ...initialTargetState("healthy"), lastOutcome: "healthy" }, stateDir);
  const corruptPath = await saveTargetState({
    ...initialTargetState("corrupt"), lifecycle: "escalated", lastUnknownAt: "2026-12-02T00:00:00.000Z",
  }, stateDir);
  const corrupt = '{"private-fixture-value"';
  await writeFile(corruptPath, corrupt);
  const unreadablePath = await saveTargetState(initialTargetState("unreadable"), stateDir);
  await rm(unreadablePath);
  await mkdir(unreadablePath);
  const wrongPath = await saveTargetState(initialTargetState("wrong-target"), stateDir);
  await writeFile(wrongPath, JSON.stringify(initialTargetState("healthy")));

  const status = await runCli(["status", "-c", configPath], env);
  assert.equal(status.code, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /private-fixture-value/);
  const result = JSON.parse(status.stdout);
  assert.deepEqual(result.targets.map((item: { target: string; stateStatus: string; lifecycle: string | null }) =>
    [item.target, item.stateStatus, item.lifecycle]), [
    ["healthy", "available", "idle"],
    ["never-probed", "missing", "idle"],
    ["corrupt", "corrupt", null],
    ["unreadable", "unreadable", null],
    ["wrong-target", "corrupt", null],
  ]);
  assert.equal(result.targets[0].lastOutcome, "healthy");
  for (const degraded of result.targets.slice(2)) {
    assert.equal(degraded.consecutiveFailures, null);
    assert.equal(degraded.paused, null);
  }

  const selected = await runCli(["status", "-c", configPath, "-t", "unreadable"], env);
  assert.equal(selected.code, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout).targets.map((item: { stateStatus: string }) => item.stateStatus), ["unreadable"]);
  const handle = await runCli(["handle", "-c", configPath, "-t", "corrupt"], env);
  assert.equal(handle.code, 1);
  assert.match(handle.stderr, /invalid state file for target corrupt/);
  assert.doesNotMatch(handle.stderr, /private-fixture-value/);
  await assert.rejects(access(marker), { code: "ENOENT" });
  assert.equal(await readFile(corruptPath, "utf8"), corrupt);
});

test("CLI composes live proxy checks, explains failures, and records external recovery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-composition-"));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  let upstreamBody = '{"forwarded":true}';
  let forwarded = 0;
  const upstream = http.createServer((request, response) => {
    response.end(request.url === "/backup" ? '{"forwarded":true}' : upstreamBody);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxy = http.createServer(async (_request, response) => {
    forwarded += 1;
    try {
      const result = await fetch(upstreamUrl, { signal: AbortSignal.timeout(1000) });
      const body = await result.text();
      response.writeHead(result.status).end(body);
    } catch {
      response.writeHead(502).end();
    }
  });
  const port = await freePort();
  let stopWatch: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopWatch?.();
    } finally {
      await Promise.all([proxy, upstream].map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
      await rm(dir, { recursive: true, force: true });
    }
  });

  const readiness = (url: string) => ({
    url, timeoutMs: 2000, jsonEquals: [{ path: ["forwarded"], equals: true }],
  });
  const forwardCheck = readiness(`http://127.0.0.1:${port}/check-forwarding?secret=isolated`);
  await writeFile(configPath, JSON.stringify({
    targets: [
      {
        name: "proxy",
        probe: {
          kind: "composite", mode: "all", intervalMs: 200,
          checks: [
            { id: "listener", probe: { kind: "tcp", host: "127.0.0.1", port } },
            { id: "forwarding", probe: forwardCheck },
          ],
        },
        guardrails: { confirmFailures: 2 },
        policy: { handler: "escalate" },
      },
      {
        name: "redundant-entry",
        probe: {
          kind: "composite", mode: "any",
          checks: [
            { id: "proxy", probe: forwardCheck },
            { id: "backup", probe: readiness(upstreamUrl + "/backup") },
          ],
        },
      },
    ],
  }));
  const validate = (...args: string[]) => runCli(["validate", "-c", configPath, ...args], env);
  const plan = await validate();
  assert.equal(plan.code, 0);
  assert.equal(forwarded, 0);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  assert.doesNotMatch(plan.stdout, /secret=isolated/);
  assert.deepEqual(JSON.parse(plan.stdout).targets[0].probePlan, {
    mode: "all", intervalMs: 200,
    checks: [{ id: "listener", kind: "tcp", timeoutMs: 3000 }, { id: "forwarding", kind: "http", timeoutMs: 2000 }],
  });
  const down = await validate("--probe");
  assert.equal(down.code, 1);
  const downTargets = JSON.parse(down.stdout).targets;
  assert.equal(downTargets[0].probeResult.composite.verdict, "unhealthy");
  assert.equal(downTargets[0].probeResult.composite.checks[0].verdict, "unhealthy");
  assert.equal(downTargets[1].probeResult.composite.verdict, "healthy");
  assert.deepEqual(downTargets[1].probeResult.composite.checks.map((check: { verdict: string }) => check.verdict),
    ["unhealthy", "healthy"]);

  await new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath, "-t", "proxy"], {
    env, stdio: "ignore",
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  stopWatch = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    assert.equal(await closed, 0);
  };
  const readStatus = async () => {
    const output = await runCli(["status", "-c", configPath, "-t", "proxy"], env);
    assert.equal(output.code, 0, output.stderr);
    assert.doesNotMatch(output.stdout, /secret=isolated|unsafe-fixture-body/);
    return JSON.parse(output.stdout);
  };
  await waitFor(async () => (await readStatus()).targets[0].lastCompositeProbe?.verdict === "healthy");
  assert.ok(forwarded > 0);

  upstreamBody = "<html>unsafe-fixture-body</html>";
  await waitFor(async () => (await readStatus()).targets[0].lastOutcome === "escalated");
  const failed = await readStatus();
  const unhealthy = failed.targets[0];
  assert.deepEqual(unhealthy.lastCompositeProbe.checks.map((check: { verdict: string }) => check.verdict),
    ["healthy", "unhealthy"]);
  assert.equal(unhealthy.lastCompositeProbe.checks[1].status, 200);
  assert.equal(failed.pendingAlerts.count, 1);

  upstreamBody = JSON.stringify({ forwarded: true, pad: "x".repeat(65_536) });
  await waitFor(async () => (await readStatus()).targets[0].lastCompositeProbe?.verdict === "indeterminate");
  const unknown = await readStatus();
  const firstUnknown = unknown.targets[0];
  await waitFor(async () => (await readStatus()).targets[0].lastCompositeProbe.at > firstUnknown.lastCompositeProbe.at);
  const persistentUnknown = await readStatus();
  assert.equal(persistentUnknown.targets[0].lastCompositeProbe.verdict, "indeterminate");
  assert.equal(persistentUnknown.targets[0].consecutiveFailures, firstUnknown.consecutiveFailures);
  assert.equal(persistentUnknown.pendingAlerts.count, 1);

  upstreamBody = '{"forwarded":true}';
  await waitFor(async () => {
    const { targets: [target] } = await readStatus();
    return target.openIncidentId === null && target.lastCompositeProbe?.verdict === "healthy";
  });
  const incidents = await runCli(["incidents", "-t", "proxy"], env);
  assert.equal(incidents.code, 0);
  assert.doesNotMatch(incidents.stdout, /secret=isolated|unsafe-fixture-body/);
  const rows: IncidentRecord[] = JSON.parse(incidents.stdout).incidents;
  assert.ok(rows.some((row) => row.outcome === "escalated" &&
    row.evidence.initialProbe?.composite?.checks[1]?.verdict === "unhealthy"));
  assert.ok(rows.some((row) => row.outcome === "resolved_externally" &&
    row.evidence.resolvedIncidentId === failed.pendingAlerts.items[0].incidentId));
});

test("status --runtime shows the watch startup config across disk edits and process exit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-runtime-"));
  const configPath = join(dir, "targets.json");
  const otherPath = join(dir, "other.json");
  const stateDir = join(dir, "state");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const observed = {
    name: "observed",
    probe: { url: "http://sensitive-user:sensitive-pass@127.0.0.1:9/health?secret=x", intervalMs: 30_000 },
    policy: { handler: "observe" },
  };
  const excluded = { name: "excluded", probe: { url: "http://127.0.0.1:9" } };
  const targets = [observed, excluded];
  await writeFile(configPath, JSON.stringify({ targets }));
  const inspect = () => runCli(["status", "--runtime"], env);
  const initial = await inspect();
  assert.equal(initial.code, 0);
  assert.equal(JSON.parse(initial.stdout).status, "unknown");
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  assert.equal((await runCli(["status", "--runtime", "-c", configPath], env)).code, 2);

  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath, "-t", "observed"], {
    env,
    stdio: "ignore",
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    await rm(dir, { recursive: true, force: true });
  });

  await waitFor(async () => JSON.parse((await inspect()).stdout).status === "running");
  const expectedTargets = [{
    target: "observed", probeKind: "http", intervalMs: 30_000, handler: "observe", authorized: false,
  }];
  const edited = { targets: [{
    ...observed, probe: { ...observed.probe, intervalMs: 12_345 },
  }, excluded] };
  await Promise.all([
    writeFile(configPath, JSON.stringify(edited)),
    writeFile(otherPath, JSON.stringify(edited)),
  ]);
  const configured = await runCli(["status", "-c", otherPath], env);
  assert.equal(configured.code, 0);
  assert.equal(JSON.parse(configured.stdout).configPath, otherPath);
  assert.equal(JSON.parse(configured.stdout).targets[0].intervalMs, 12_345);

  const live = await inspect();
  assert.equal(live.code, 0);
  assert.doesNotMatch(live.stdout, /sensitive-user|sensitive-pass|secret=x/);
  const runtime = JSON.parse(live.stdout);
  assert.equal(runtime.status, "running");
  assert.equal(runtime.watchers[0].configPath, configPath);
  assert.equal(runtime.watchers[0].pid, child.pid);
  assert.deepEqual(runtime.watchers[0].targets, expectedTargets);

  const snapshotPath = join(stateDir, "watch", `${child.pid}.json`);
  const raw = JSON.parse(await readFile(snapshotPath, "utf8"));
  await writeFile(snapshotPath, JSON.stringify({ ...raw, lastHeartbeatAt: "2000-01-01T00:00:00Z" }));
  assert.equal(JSON.parse((await inspect()).stdout).status, "unknown");

  child.kill("SIGTERM");
  assert.equal(await closed, 0);
  const stopped = JSON.parse((await inspect()).stdout);
  assert.equal(stopped.status, "stopped");
  assert.equal(typeof stopped.watchers[0].stoppedAt, "string");
  assert.deepEqual(stopped.watchers[0].targets, expectedTargets);
  await assert.rejects(access(snapshotPath), { code: "ENOENT" });
});

test("CLI help, missing/unknown command, and option scope validation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-opts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "targets.json");
  await writeFile(configPath, JSON.stringify({ targets: [{ name: "svc", probe: { url: "http://127.0.0.1:9" } }] }));

  for (const flag of ["--help", "-h"]) {
    const res = await runCli([flag]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Usage:/);
  }

  const noArgs = await runCli([]);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stdout, /Usage:/);

  const bogus = await runCli(["bogus", "-c", configPath]);
  assert.equal(bogus.code, 2);
  assert.match(bogus.stderr, /unknown command: bogus/);

  for (const cmd of ["status", "validate"]) {
    const badAll = await runCli([cmd, "-c", configPath, "--all-records"]);
    assert.equal(badAll.code, 2);
    assert.match(badAll.stderr, /--all-records requires watch/);
  }

  for (const args of [
    ["pause", "extra", "-c", configPath, "-t", "svc"],
    ["resume", "extra", "-c", configPath, "-t", "svc"],
    ["pause", "-c", configPath, "-t", "svc", "--probe"],
    ["resume", "-c", configPath, "-t", "svc", "--limit", "5"],
  ]) {
    const res = await runCli(args);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /unexpected maintenance arguments/);
  }
});

test("CLI probe runs read-only and returns exit 0 on healthy or 1 on unhealthy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-probe-"));
  const stateDir = join(dir, "never-created");
  const configPath = join(dir, "targets.json");
  let status = 200;
  const server = http.createServer((_req, res) => {
    res.writeHead(status);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(
    configPath,
    JSON.stringify({ targets: [{ name: "svc", probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 500 } }] }),
  );
  const env = { ...process.env, IOA_STATE_DIR: stateDir };

  const missingTarget = await runCli(["probe", "-c", configPath], env);
  assert.equal(missingTarget.code, 2);
  assert.match(missingTarget.stderr, /missing --target/);

  const unknownTarget = await runCli(["probe", "-c", configPath, "-t", "nope"], env);
  assert.equal(unknownTarget.code, 2);
  assert.match(unknownTarget.stderr, /unknown target: nope/);

  const healthy = await runCli(["probe", "-c", configPath, "-t", "svc"], env);
  assert.equal(healthy.code, 0);
  const healthyJson = JSON.parse(healthy.stdout) as { ok: boolean; status: number };
  assert.equal(healthyJson.ok, true);
  assert.equal(healthyJson.status, 200);

  status = 503;
  const unhealthy = await runCli(["probe", "-c", configPath, "-t", "svc"], env);
  assert.equal(unhealthy.code, 1);
  const unhealthyJson = JSON.parse(unhealthy.stdout) as { ok: boolean; status: number };
  assert.equal(unhealthyJson.ok, false);
  assert.equal(unhealthyJson.status, 503);

  await assert.rejects(access(stateDir), { code: "ENOENT" });
});

test("CLI list and status --target filter targets and pending alerts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-list-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "alpha",
          probe: { url: "http://127.0.0.1:9/health" },
          recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
        },
        {
          name: "beta",
          probe: { kind: "tcp", host: "127.0.0.1", port: 7890 },
        },
      ],
    }),
  );

  for (const name of ["alpha", "beta"]) {
    await saveTargetState(initialTargetState(name, "2026-12-01T00:00:00.000Z"), stateDir);
    await enqueueAlert(
      createAlertRecord(
        {
          id: `inc-${name}`,
          target: name,
          startedAt: "2026-12-01T00:00:00.000Z",
          endedAt: "2026-12-01T00:00:01.000Z",
          outcome: "escalated",
          evidence: { reason: "down" },
        },
        { severity: "high", priority: "P1" },
      ),
      stateDir,
    );
  }

  const listRes = await runCli(["list", "-c", configPath]);
  assert.equal(listRes.code, 0);
  assert.match(listRes.stdout, /alpha\thttp:\/\/127\.0\.0\.1:9\/health\trestart:authorized/);
  assert.match(listRes.stdout, /beta\ttcp:\/\/127\.0\.0\.1:7890\tread-only/);

  const filteredStatus = await runCli(["status", "-c", configPath, "-t", "alpha"], {
    ...process.env,
    IOA_STATE_DIR: stateDir,
  });
  assert.equal(filteredStatus.code, 0);
  const parsed = JSON.parse(filteredStatus.stdout) as {
    targets: Array<{ target: string }>;
    pendingAlerts: { count: number; items: Array<{ target: string }> };
  };
  assert.deepEqual(parsed.targets.map((entry) => entry.target), ["alpha"]);
  assert.equal(parsed.pendingAlerts.count, 1);
  assert.equal(parsed.pendingAlerts.items[0]?.target, "alpha");
});

test("CLI handle validates --target and returns exit 0 on healthy or 1 on escalated", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-handle-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  let status = 200;
  const server = http.createServer((_req, res) => {
    res.writeHead(status);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "svc",
          probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 500 },
          recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
        },
      ],
    }),
  );
  const env = { ...process.env, IOA_STATE_DIR: stateDir };

  assert.equal((await runCli(["handle", "-c", configPath], env)).code, 2);
  assert.equal((await runCli(["handle", "-c", configPath, "-t", "unknown"], env)).code, 2);

  const healthy = await runCli(["handle", "-c", configPath, "-t", "svc"], env);
  assert.equal(healthy.code, 0);
  assert.equal((JSON.parse(healthy.stdout) as IncidentRecord).outcome, "healthy");

  status = 503;
  const escalated = await runCli(["handle", "-c", configPath, "-t", "svc"], env);
  assert.equal(escalated.code, 1);
  assert.equal((JSON.parse(escalated.stdout) as IncidentRecord).outcome, "escalated");
});

test("CLI watch --all-records emits every healthy heartbeat to stdout while keeping ledger compact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-all-records-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [{ name: "hb", probe: { url: `http://127.0.0.1:${port}/health`, intervalMs: 100 } }],
    }),
  );

  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath, "--all-records"], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  const lines = () =>
    stdout
      .slice(0, stdout.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as IncidentRecord);

  await waitFor(async () => lines().filter((record) => record.outcome === "healthy").length >= 2);
  child.kill("SIGTERM");
  assert.equal(await closed, 0);

  assert.ok(lines().filter((record) => record.outcome === "healthy").length >= 2);
  const ledger = await readRecentIncidents(stateDir);
  assert.equal(ledger.filter((record) => record.outcome === "healthy").length, 1);
});

test("CLI watch isolates per-target errors and reports them to stderr via onError", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-watch-onerror-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  // Save a valid state first so we discover its exact hashed path, then corrupt it.
  const brokenPath = await saveTargetState(initialTargetState("broken", "2026-12-01T00:00:00.000Z"), stateDir);
  await writeFile(brokenPath, "{corrupt-json", "utf8");

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        { name: "broken", probe: { url: `http://127.0.0.1:${port}/broken`, intervalMs: 100 } },
        { name: "healthy", probe: { url: `http://127.0.0.1:${port}/ok`, intervalMs: 100 } },
      ],
    }),
  );

  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const lines = () =>
    stdout
      .slice(0, stdout.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as IncidentRecord);

  await waitFor(
    async () =>
      lines().some((record) => record.target === "healthy" && record.outcome === "healthy") &&
      stderr.includes("[watch:broken]"),
  );
  child.kill("SIGTERM");
  assert.equal(await closed, 0);
  assert.match(stderr, /\[watch:broken\]/);
  assert.ok(lines().some((record) => record.target === "healthy" && record.outcome === "healthy"));
});

test("CLI validate --probe cancels cleanly on SIGTERM without probing remaining targets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-validate-abort-"));
  const configPath = join(dir, "targets.json");
  let firstArrived = false;
  let secondHit = false;
  const sockets = new Set<Socket>();
  let stopChild: (() => Promise<void>) | undefined;

  const server = http.createServer((req, res) => {
    if (req.url === "/first") {
      firstArrived = true;
      return;
    }
    secondHit = true;
    res.writeHead(200);
    res.end("ok");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    try {
      await stopChild?.();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        { name: "first", probe: { url: `http://127.0.0.1:${port}/first`, timeoutMs: 10_000 } },
        { name: "second", probe: { url: `http://127.0.0.1:${port}/second`, timeoutMs: 1000 } },
      ],
    }),
  );

  const child = spawn(process.execPath, [cliPath, "validate", "-c", configPath, "--probe"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  stopChild = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    await closed;
  };

  await waitFor(async () => firstArrived);
  child.kill("SIGTERM");
  const code = await closed;
  assert.equal(code, 1);

  const parsed = JSON.parse(stdout) as { valid: boolean; probesOk: boolean; targets: unknown[] };
  assert.equal(parsed.valid, true);
  assert.equal(parsed.probesOk, false);
  assert.equal(parsed.targets.length, 1);
  assert.equal(secondHit, false);
});

test("CLI top-level error handler reports missing config and unknown flags with exit 1", async () => {
  const missingConfig = await runCli(["list", "-c", "/nonexistent/ioa-missing-targets.json"]);
  assert.equal(missingConfig.code, 1);
  assert.match(missingConfig.stderr, /cannot read config/);

  const unknownFlag = await runCli(["--definitely-invalid"]);
  assert.equal(unknownFlag.code, 1);
  assert.ok(unknownFlag.stderr.trim().length > 0);
});

test("CLI diagnose uses direct dependencies only when the target needs more evidence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-diagnose-"));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state");
  const marker = join(dir, "write-ran");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const reads: string[] = [];
  let verdict: "healthy" | "unhealthy" | "indeterminate" = "healthy";

  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    reads.push(path);
    if (path !== "/goal") {
      res.writeHead(200).end();
      return;
    }
    if (verdict === "unhealthy") {
      res.writeHead(503).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(verdict === "healthy"
      ? { ready: true }
      : { padding: "x".repeat(66_000) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await writeFile(configPath, JSON.stringify({
    targets: [
      {
        name: "Application",
        probe: {
          url: `${origin}/goal?token=private-test-token`,
          jsonEquals: [{ path: ["ready"], equals: true }],
        },
        dependsOn: ["Relay"],
        recovery: {
          kind: "restart", allowed: true, executable: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
        },
      },
      { name: "Relay", probe: { url: `${origin}/relay` }, dependsOn: ["Upstream"] },
      { name: "Upstream", probe: { url: `${origin}/upstream` } },
    ],
  }));
  const args = ["diagnose", "--config", configPath, "--target", "Application"];

  for (verdict of ["healthy", "unhealthy", "indeterminate"] as const) {
    reads.length = 0;
    const result = await runCli(args, env);
    assert.equal(result.stderr, "");
    assert.equal(result.code, verdict === "healthy" ? 0 : 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.verdict, verdict);
    assert.equal(report.target, "Application");
    assert.equal(report.observations[0].target, "Application");
    if (verdict === "healthy") {
      assert.deepEqual(reads, ["/goal"]);
      assert.equal(report.stopReason, "goal-healthy");
      assert.deepEqual(report.unobservedDependencies, ["Relay"]);
    } else {
      assert.deepEqual(reads, ["/goal", "/relay"]);
      assert.equal(report.observations[1].target, "Relay");
      assert.equal(report.observations[1].verdict, "healthy");
      assert.equal(report.observations[1].reason, `target-${verdict}`);
      assert.deepEqual(report.unobservedDependencies, []);
    }
    assert.doesNotMatch(result.stdout, /private-test-token|127\.0\.0\.1/);
  }
  const missing = await runCli(["diagnose", "--config", configPath], env);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /missing --target/);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  await assert.rejects(access(marker), { code: "ENOENT" });
});
