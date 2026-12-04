import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { diagnoseLocalTarget } from "../src/diagnostics/local.ts";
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
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env, cwd });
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

test("diagnose uses current evidence to select checks on one loopback service", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-diagnose-"));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state");
  const marker = join(dir, "restart-ran");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const sockets = new Set<Socket>();
  let mode: "healthy" | "unhealthy" | "oversized" | "no-response" | "hang" = "healthy";
  let requests = 0;
  let connections = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    if (mode === "hang") return;
    if (mode === "no-response") {
      res.destroy();
      return;
    }
    res.writeHead(mode === "unhealthy" ? 503 : 200);
    res.end(mode === "oversized" ? "x".repeat(66_000) : '{"ready":true}');
  });
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const port = (server.address() as AddressInfo).port;
  const app = {
    name: "app",
    probe: {
      url: `http://127.0.0.1:${port}/ready?token=synthetic-secret`, timeoutMs: 10_000,
      jsonEquals: [{ path: ["ready"], equals: true }],
    },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
    },
  } as const;
  const tcp = { name: "listener", probe: { kind: "tcp", host: "127.0.0.1", port } } as const;
  const other = { name: "other", probe: { ...tcp.probe, port: port === 65535 ? port - 1 : port + 1 } };
  await writeFile(configPath, JSON.stringify({ targets: [app, tcp, other] }));
  const args = ["diagnose", "-c", configPath, "-t", "app"];
  type Report = Awaited<ReturnType<typeof diagnoseLocalTarget>>;
  async function run(expectedCode: number) {
    const result = await runCli(args, env);
    assert.equal(result.code, expectedCode, result.stderr);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /127\.0\.0\.1|synthetic-secret|ready/);
    return JSON.parse(result.stdout) as Report;
  }

  const healthy = await run(0);
  assert.equal(healthy.stopReason, "goal-satisfied");
  assert.deepEqual(healthy.steps.map(({ id }) => id), ["http-read", "http-health"]);
  assert.equal(connections, 1);
  assert.equal(requests, 1);

  mode = "unhealthy";
  const unhealthy = await run(1);
  assert.equal(unhealthy.stopReason, "http-response-observed");
  assert.deepEqual(unhealthy.steps.map(({ id, verdict, status }) => [id, verdict, status]), [
    ["http-read", undefined, undefined], ["http-health", "unhealthy", 503], ["http-response", "healthy", 503],
  ]);
  assert.ok(unhealthy.steps[0]?.evidenceId);
  assert.equal(new Set(unhealthy.steps.map(({ evidenceId }) => evidenceId)).size, 1);
  assert.equal(connections, 2);
  assert.equal(requests, 2);

  mode = "oversized";
  const unknown = await run(2);
  assert.equal(unknown.verdict, "indeterminate");
  assert.equal(unknown.stopReason, "http-response-observed");
  assert.equal(connections, 3);

  mode = "no-response";
  const fallback = await run(2);
  assert.equal(fallback.verdict, "indeterminate");
  assert.equal(fallback.stopReason, "tcp-assessed");
  assert.deepEqual(fallback.steps.map(({ id }) => id), ["http-read", "http-health", "http-response", "tcp-read", "tcp-connect"]);
  assert.deepEqual(fallback.steps.slice(-2).map(({ target }) => target), ["listener", "listener"]);
  assert.ok(fallback.steps[3]?.evidenceId);
  assert.equal(fallback.steps[3]?.evidenceId, fallback.steps[4]?.evidenceId);
  assert.equal(fallback.steps[4]?.verdict, "healthy");
  assert.equal(connections, 5);
  assert.equal(requests, 4);

  for (const targets of [[app, other], [app, tcp, { ...tcp, name: "duplicate-endpoint" }]]) {
    await writeFile(configPath, JSON.stringify({ targets }));
    const noTcp = await run(2);
    assert.equal(noTcp.stopReason, "no-capability");
    assert.deepEqual(noTcp.steps.map(({ id }) => id), ["http-read", "http-health", "http-response"]);
  }
  assert.equal(connections, 7);
  await writeFile(configPath, JSON.stringify({ targets: [app, tcp, other, {
    name: "off-loopback", probe: { url: "http://example.invalid/health" },
  }] }));
  const remote = await runCli([...args.slice(0, -1), "off-loopback"], env);
  assert.equal(remote.code, 2);
  assert.deepEqual(JSON.parse(remote.stdout).steps, []);
  const proxy = await runCli(args, { ...env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${port}` });
  assert.equal(proxy.code, 2);
  assert.equal(JSON.parse(proxy.stdout).stopReason, "proxy-enabled");
  assert.equal(connections, 7);

  mode = "hang";
  const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  try {
    await waitFor(async () => requests === 7);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
  assert.equal(await closed, 2);
  const cancelled = JSON.parse(stdout) as Report;
  assert.equal(cancelled.stopReason, "cancelled");
  assert.deepEqual(cancelled.steps.map(({ id, outcome }) => [id, outcome]), [["http-read", "interrupted"]]);
  // Native fetch may replace its aborted socket during cleanup without sending a request.
  assert.equal(requests, 7);
  await waitFor(async () => sockets.size === 0);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("diagnose matches equivalent IPv6 TCP candidates", { timeout: 5000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-diagnose-ipv6-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "targets.json");
  const server = http.createServer((_req, res) => res.destroy());
  await once(server.listen(0, "::1"), "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const app = { name: "app", probe: { url: `http://[::1]:${port}/health` } };
  const expanded = { name: "expanded", probe: { kind: "tcp", host: "0:0:0:0:0:0:0:1", port } };
  const compressed = { name: "compressed", probe: { ...expanded.probe, host: "::1" } };

  async function diagnose(targets: typeof expanded[]) {
    await writeFile(configPath, JSON.stringify({ targets: [app, ...targets] }));
    const result = await runCli(["diagnose", "-c", configPath, "-t", "app"]);
    assert.equal(result.code, 2, result.stderr);
    return JSON.parse(result.stdout) as Awaited<ReturnType<typeof diagnoseLocalTarget>>;
  }

  await t.test("expanded address alone supplies a TCP check", async () => {
    const report = await diagnose([expanded]);
    assert.equal(report.stopReason, "tcp-assessed");
    assert.deepEqual(report.steps.slice(-2).map(({ id, target, verdict }) => [id, target, verdict]), [
      ["tcp-read", "expanded", undefined], ["tcp-connect", "expanded", "healthy"],
    ]);
  });

  await t.test("expanded and compressed addresses together are ambiguous", async () => {
    const report = await diagnose([expanded, compressed]);
    assert.equal(report.stopReason, "no-capability");
    assert.deepEqual(report.steps.map(({ id }) => id), ["http-read", "http-health", "http-response"]);
  });
});

test("diagnose enforces pre-cancellation, step budget and global timeout", { timeout: 5000 }, async (t) => {
  const sockets = new Set<Socket>();
  let hang = false;
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    if (!hang) res.end("ok");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  const app = { name: "app", probe: { url: `http://127.0.0.1:${port}`, timeoutMs: 3000 } };
  const cancelled = await diagnoseLocalTarget(app, [app], { signal: AbortSignal.abort() });
  assert.equal(cancelled.stopReason, "cancelled");
  assert.deepEqual(cancelled.steps, []);

  const spent = await diagnoseLocalTarget(app, [app], { maxSteps: 1 });
  assert.equal(spent.stopReason, "step-limit");
  assert.equal(spent.verdict, "indeterminate");
  assert.deepEqual(spent.steps.map(({ id, outcome }) => [id, outcome]), [["http-read", "completed"]]);
  assert.equal(requests, 1);

  hang = true;
  const timedOut = await diagnoseLocalTarget(app, [app], { timeoutMs: 100 });
  assert.equal(timedOut.stopReason, "timeout");
  assert.deepEqual(timedOut.steps.map(({ id, outcome }) => [id, outcome]), [["http-read", "interrupted"]]);
});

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
    const response = await runCli(["status", "--json", "-c", configPath, "-t", "service"], env);
    assert.equal(response.code, 0, response.stderr);
    assert.doesNotMatch(response.stdout, /verifier-fixture-value/);
    const { health, recovery } = JSON.parse(response.stdout).targets[0];
    assert.equal(recovery.lastOutcome, outcome);
    assert.equal(health.routine.status, "fresh");
    assert.equal(health.routine.observation.verdict, "unhealthy");
    assert.equal(health.routine.observation.at, record.evidence.initialProbe?.at);
    assert.equal(health.routine.observation.statusCode, 503);
    assert.equal(health.verification.observation.verdict,
      mode === "ready" ? "healthy" : mode === "pending" ? "unhealthy" : "indeterminate");
    assert.equal(health.verification.observation.at, record.evidence.verification?.observed.at(-1)?.at);
    assert.notEqual(health.verification.observation.probeId, health.routine.observation.probeId);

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
  assert.equal(result.targets[0].health.routine.status, "not-observed");
  assert.equal(result.targets[1].health.routine.status, "not-observed");
  for (const degraded of result.targets.slice(2)) {
    assert.equal(degraded.consecutiveFailures, null);
    assert.equal(degraded.paused, null);
    assert.equal(degraded.health.routine.status, "unknown");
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
  const monitored = await readStatus();
  assert.equal(monitored.runtime.status, "running");
  assert.deepEqual(monitored.runtime.watchers[0].targets.map(({ target }: { target: string }) => target), ["proxy"]);
  assert.equal(monitored.targets[0].health.routine.observation.source, "watch");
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
  assert.equal(persistentUnknown.targets[0].health.routine.observation.verdict, "indeterminate");
  assert.equal(persistentUnknown.targets[0].health.routine.observation.at,
    persistentUnknown.targets[0].lastCompositeProbe.at);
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

test("status keeps recent probe verdicts distinct from recovery, maintenance, and configuration identity", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-health-"));
  const stateDir = join(dir, "state");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const configPath = join(dir, "targets.json");
  const marker = join(dir, "recovery-ran");
  let replies = 0;
  let statusCode = 200;
  let body = '{"healthy":true}';
  const server = http.createServer((_request, response) => {
    replies += 1;
    response.writeHead(statusCode, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const target = {
    name: "app",
    probe: {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`,
      jsonEquals: [{ path: ["healthy"], equals: true }],
    },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
    },
  };
  const configure = () => writeFile(configPath, JSON.stringify({ targets: [target] }));
  const call = (command: string, ...args: string[]) => runCli([command, "-c", configPath, "-t", "app", ...args], env);
  const inspect = async () => {
    const reply = await call("status", "--json");
    assert.equal(reply.code, 0, reply.stderr);
    return JSON.parse(reply.stdout).targets[0];
  };
  await configure();
  assert.equal((await inspect()).health.routine.status, "not-observed");
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  assert.equal((await call("handle")).code, 0);
  const good = await inspect();
  assert.equal(good.health.routine.observation.verdict, "healthy");
  assert.equal(good.lastOutcome, "healthy");

  body = JSON.stringify({ healthy: true, padding: "x".repeat(66_000) });
  for (let index = 0; index < 2; index++) {
    assert.equal((await call("handle")).code, 0);
    const unknown = await inspect();
    assert.equal(unknown.health.routine.status, "fresh");
    assert.equal(unknown.health.routine.observation.verdict, "indeterminate");
    assert.ok(unknown.health.routine.observation.at > good.health.routine.observation.at);
    assert.equal(unknown.recovery.lastOutcome, "healthy");
  }
  const human = await call("status", "--human");
  assert.match(human.stdout, /last outcome: healthy/);
  assert.match(human.stdout, /Health: fresh \(indeterminate /);

  const beforePause = await inspect();
  assert.equal((await call("pause")).code, 0);
  const paused = await inspect();
  assert.deepEqual(paused.health, beforePause.health);
  assert.equal(paused.control.paused, true);
  statusCode = 503;
  await call("handle");
  const down = await inspect();
  assert.equal(down.health.routine.observation.verdict, "unhealthy");
  assert.equal(down.control.paused, true);
  statusCode = 200;
  body = '{"healthy":true}';
  await call("handle");
  assert.equal((await inspect()).health.routine.observation.verdict, "healthy");
  assert.equal((await call("resume")).code, 0);

  const saved = await loadTargetState("app", stateDir);
  assert.ok(saved.lastHealthObservation);
  const reviewAt = new Date().toISOString();
  const statePath = await saveTargetState({
    ...saved,
    lastHealthObservation: { ...saved.lastHealthObservation, at: new Date(0).toISOString() },
    actionReviewRequiredAt: reviewAt,
    attemptTimestamps: [reviewAt],
  }, stateDir);
  const bytes = await readFile(statePath, "utf8");
  assert.equal((await inspect()).health.routine.status, "stale");
  const readCount = replies;
  target.probe.url += "-replacement";
  await configure();
  assert.equal((await inspect()).health.routine.status, "config-mismatch");
  assert.equal(replies, readCount);
  assert.equal(await readFile(statePath, "utf8"), bytes);

  statusCode = 503;
  assert.equal((await call("handle")).code, 1);
  const after = await loadTargetState("app", stateDir);
  assert.equal(after.actionReviewRequiredAt, reviewAt);
  assert.deepEqual(after.attemptTimestamps, [reviewAt]);
  assert.equal((await inspect()).health.routine.status, "fresh");
  await assert.rejects(access(marker), { code: "ENOENT" });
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
  const effect = join(dir, "excluded-restart");
  const excluded = {
    name: "excluded",
    probe: { url: "http://127.0.0.1:9" },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", effect],
    },
  };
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
  const discover = (args: string[]) => runCli(args, env, dir);
  const inferred = await discover(["status", "--json"]);
  assert.equal(inferred.code, 0, inferred.stderr);
  assert.equal(JSON.parse(inferred.stdout).configPath, configPath);
  assert.deepEqual(JSON.parse(inferred.stdout).targets.map(({ target }: { target: string }) => target), ["observed"]);
  assert.match(inferred.stderr, /using active watch config/);
  const human = await discover(["status", "--human"]);
  assert.match(human.stdout, /active watch/);
  assert.match(human.stdout, /observed .*last outcome/);
  assert.doesNotMatch(human.stdout, /excluded|sensitive-pass/);

  const pause = await discover(["pause", "-t", "observed"]);
  assert.equal(pause.code, 0, pause.stderr);
  assert.equal((await loadTargetState("observed", stateDir))?.pausedUntil !== undefined, true);
  const resume = await discover(["resume", "-t", "observed"]);
  assert.equal(resume.code, 0, resume.stderr);
  assert.equal((await loadTargetState("observed", stateDir))?.pausedUntil, undefined);

  const excludedPause = await discover(["pause", "-t", "excluded"]);
  assert.equal(excludedPause.code, 2);
  assert.match(excludedPause.stderr, /outside the active watch selection/);
  assert.equal((await loadTargetState("excluded", stateDir))?.pausedUntil, undefined);
  const excludedHandle = await discover(["handle", "-t", "excluded"]);
  assert.equal(excludedHandle.code, 2);
  assert.match(excludedHandle.stderr, /outside the active watch selection/);
  await assert.rejects(access(effect), { code: "ENOENT" });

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
  assert.equal("configDigest" in runtime.watchers[0], false);

  const snapshotPath = join(stateDir, "watch", `${child.pid}.json`);
  const raw = JSON.parse(await readFile(snapshotPath, "utf8"));
  const changed = await discover(["handle", "-t", "observed"]);
  assert.equal(changed.code, 2);
  assert.match(changed.stderr, /changed on disk/);
  assert.equal(changed.stdout, "");

  await writeFile(configPath, JSON.stringify({ targets }));
  const { configDigest: _digest, ...legacy } = raw;
  await writeFile(snapshotPath, JSON.stringify(legacy));
  const legacyRead = await discover(["status"]);
  assert.equal(legacyRead.code, 0, legacyRead.stderr);
  const legacyWrite = await discover(["pause", "-t", "observed"]);
  assert.equal(legacyWrite.code, 2);
  assert.match(legacyWrite.stderr, /cannot be verified/);

  await writeFile(snapshotPath, JSON.stringify({ ...raw, lastHeartbeatAt: "2000-01-01T00:00:00Z" }));
  assert.equal(JSON.parse((await inspect()).stdout).status, "unknown");
  const stale = await discover(["handle", "-t", "observed"]);
  assert.equal(stale.code, 2);
  assert.match(stale.stderr, /cannot confirm active watch configuration/);
  assert.equal(stale.stdout, "");

  await writeFile(snapshotPath, JSON.stringify({ ...raw, processStartedAt: null }));
  assert.equal((await discover(["handle", "-t", "observed"])).code, 2);
  const damaged = join(stateDir, "watch", "999999.json");
  await writeFile(snapshotPath, JSON.stringify(raw));
  await writeFile(damaged, "{");
  const corrupt = await discover(["pause", "-t", "observed"]);
  assert.equal(corrupt.code, 2);
  assert.match(corrupt.stderr, /cannot confirm active watch configuration/);
  assert.equal((await loadTargetState("observed", stateDir))?.pausedUntil, undefined);
  await rm(damaged);

  const other = spawn(process.execPath, [cliPath, "watch", "-c", otherPath, "-t", "observed"], { env, stdio: "ignore" });
  const otherClosed = new Promise<number | null>((resolve) => other.once("close", resolve));
  try {
    await waitFor(async () => JSON.parse((await inspect()).stdout).watchers.length === 2);
    const ambiguous = await discover(["pause", "-t", "observed"]);
    assert.equal(ambiguous.code, 2);
    assert.match(ambiguous.stderr, /multiple active watch configurations/);
    assert.equal((await loadTargetState("observed", stateDir))?.pausedUntil, undefined);
    assert.equal((await discover(["pause", "-c", otherPath, "-t", "observed"])).code, 0);
    assert.equal((await discover(["resume", "-c", otherPath, "-t", "observed"])).code, 0);
  } finally {
    other.kill("SIGTERM");
    await otherClosed;
  }

  child.kill("SIGTERM");
  assert.equal(await closed, 0);
  const stopped = JSON.parse((await inspect()).stdout);
  assert.equal(stopped.status, "stopped");
  assert.equal(typeof stopped.watchers[0].stoppedAt, "string");
  assert.deepEqual(stopped.watchers[0].targets, expectedTargets);
  await assert.rejects(access(snapshotPath), { code: "ENOENT" });

  await mkdir(join(dir, "config"));
  await writeFile(join(dir, "config", "targets.json"), JSON.stringify({ targets }));
  assert.equal((await discover(["status"])).code, 0);
  const stoppedWrite = await discover(["pause", "-t", "observed"]);
  assert.equal(stoppedWrite.code, 2);
  assert.match(stoppedWrite.stderr, /last watch deployment is stopped/);
  assert.equal((await loadTargetState("observed", stateDir))?.pausedUntil, undefined);
});

test("CLI uses a clean workspace fallback and rejects invalid calls before creating state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-foundation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  const run = (args: string[]) => runCli(args, { ...process.env, IOA_STATE_DIR: stateDir }, dir);
  assert.match((await run(["--version"])).stdout, /^ioa \d+\.\d+\.\d+/);
  const help = await run(["deploy", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: ioa deploy --config/);
  assert.doesNotMatch(help.stdout, /--all-records/);

  for (const args of [
    ["watch", "unexpected"],
    ["validate", "--limit", "0"],
    ["handle", "--probe", "-t", "known"],
    ["incidents", "--config", "/file-that-must-not-be-read"],
    ["pause", "-t", "known", "--ttl", "25h"],
    ["status", "--human", "--json"],
    ["deploy"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, /--help for usage/);
    assert.doesNotMatch(result.stderr, /cannot read config/);
    assert.equal(result.stdout, "");
  }
  await assert.rejects(access(stateDir), { code: "ENOENT" });

  await mkdir(join(dir, "config"));
  const effect = join(dir, "unexpected-action");
  const config = { targets: [{
    name: "known", probe: { url: "http://127.0.0.1:9" },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", effect],
    },
  }] };
  const configPath = join(dir, "config", "targets.json");
  await writeFile(configPath, JSON.stringify(config));
  for (const args of [["validate"], ["list"], ["status", "--json"]]) {
    const result = await run(args);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /known/);
  }
  const rejectImplicitWrites = async (reason: RegExp) => {
    for (const command of ["handle", "pause", "resume"]) {
      const result = await run([command, "-t", "known"]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, reason);
      assert.equal(result.stdout, "");
    }
    await assert.rejects(access(effect), { code: "ENOENT" });
    assert.equal((await loadTargetState("known", stateDir))?.pausedUntil, undefined);
  };
  await rejectImplicitWrites(/no active watch configuration can be confirmed/);
  await assert.rejects(access(stateDir), { code: "ENOENT" });

  // A read-only watcher can stay alive even when its initial snapshot fails.
  const readOnlyConfig = join(dir, "live-config.json");
  await writeFile(readOnlyConfig, JSON.stringify({ targets: [{ ...config.targets[0], recovery: undefined }] }));
  await mkdir(stateDir);
  const blockedPath = join(stateDir, "watch");
  await writeFile(blockedPath, "prevent snapshot directory creation");
  const watcher = spawn(process.execPath, [cliPath, "watch", "-c", readOnlyConfig, "--all-records"], {
    cwd: dir, env: { ...process.env, IOA_STATE_DIR: stateDir }, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(watcher, "close");
  let watchError = "";
  let watchOutput = "";
  watcher.stderr.on("data", (data) => { watchError += data; });
  watcher.stdout.on("data", (data) => { watchOutput += data; });
  try {
    await waitFor(async () => watchError.includes("[watch:runtime]") && watchOutput.includes("\n"));
    await rejectImplicitWrites(/cannot confirm watch deployment state/);
    await rm(blockedPath);
    await rejectImplicitWrites(/no active watch configuration can be confirmed/);
    assert.equal(watcher.exitCode, null);
  } finally {
    watcher.kill("SIGTERM");
    await closed;
  }
  assert.equal((await run(["pause", "-c", configPath, "-t", "known"])).code, 0);
  assert.equal((await loadTargetState("known", stateDir))?.pausedUntil !== undefined, true);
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

  for (const [args, message] of [
    [["pause", "extra", "-c", configPath, "-t", "svc"], /unexpected argument: extra/],
    [["resume", "extra", "-c", configPath, "-t", "svc"], /unexpected argument: extra/],
    [["pause", "-c", configPath, "-t", "svc", "--probe"], /--probe requires validate or deploy/],
    [["resume", "-c", configPath, "-t", "svc", "--limit", "5"], /--limit requires incidents/],
  ] as const) {
    const res = await runCli([...args]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, message);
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
