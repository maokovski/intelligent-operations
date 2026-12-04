import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { TargetStatus } from "../src/cli/target-status.ts";
import type { BusinessConfig, IncidentRecord, TargetConfig } from "../src/types.ts";
import { bindRead, bindRegisteredWrite, bindTest } from "../src/tools/binding.ts";
import { runDiagnosis, type Decide, type DiagnosisReport } from "../src/diagnostics/runtime.ts";
import { readTargetState, saveTargetState } from "../src/supervisor/state.ts";
import { waitFor } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const action = fileURLToPath(new URL("./fixtures/write-effect.mjs", import.meta.url));
type Effect = { effect: string; pid: number; at: number };
type ProbeRequest = { path: string; at: number; count: number; status: number };

async function fixture(t: TestContext, cliDeadlineMs = 7000) {
  const dir = await mkdtemp(join(tmpdir(), "ioa-c2-"));
  const journal = join(dir, "effects");
  const gate = join(dir, "release");
  const config = join(dir, "targets.json");
  const effects = (): Effect[] => existsSync(journal)
    ? readFileSync(journal, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const requests: ProbeRequest[] = [];
  const controls = { app: 503, peer: 200, ready: 503, hang: false, unknown: false };
  const children = new Set<ReturnType<typeof spawn>>();
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    const events = effects();
    const status = path === "/app" ? events.some(({ effect }) => effect === "app") ? 200 : controls.app
      : path === "/ready" ? events.some(({ effect }) => effect === "ready") ? 200 : controls.ready
      : path === "/peer" ? controls.peer : 404;
    requests.push({ path, at: Date.now(), count: events.length, status });
    if (!controls.hang || path !== "/app") {
      response.writeHead(status).end((path === "/ready" && controls.ready === 200) || (path === "/app" && controls.unknown)
        ? " ".repeat(70_000) : '{"ok":true}');
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    // After SIGKILL of the CLI the detached action can outlive its parent.
    for (const { pid } of effects()) {
      if (liveActions.has(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        }
      }
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const liveActions = new Set<number>();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const target: TargetConfig = {
    name: "app", probe: { url: base + "/app", timeoutMs: 1000, intervalMs: 100 },
    verification: { attempts: 1, probe: { url: base + "/ready", timeoutMs: 1000 } },
    recovery: { kind: "restart", allowed: true, executable: process.execPath, args: [action, journal, "app", "0"] },
  };
  const peer: TargetConfig = {
    name: "peer", probe: { url: base + "/peer", timeoutMs: 1000 },
    recovery: { kind: "restart", allowed: true, executable: process.execPath, args: [action, journal, "peer", "0"] },
  };
  const standalone: BusinessConfig = {
    name: "standalone", mode: "all", checks: [{ id: "app-health", target: "app", test: "http-health" }],
    write: { target: "app", when: "app-health" },
  };
  const composite: BusinessConfig = {
    ...standalone, name: "composite", mode: "any",
    checks: [...standalone.checks, { id: "peer-health", target: "peer", test: "http-health" }],
  };
  const configure = (businesses: unknown[] = [standalone, composite]) =>
    writeFile(config, JSON.stringify({ targets: [target, peer], businesses }));
  function launch(command: string, ...args: string[]) {
    const configArgs = command === "incidents" ? [] : ["--config", config];
    return launchCli(command, ...configArgs, ...args);
  }
  function launchCli(command: string, ...args: string[]) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(https?_proxy|all_proxy|node_use_env_proxy|node_options)$/i.test(key)));
    const child = spawn(process.execPath, [cli, command, ...args], {
      env: { ...env, IOA_STATE_DIR: dir }, stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    const deadline = setTimeout(() => child.kill("SIGKILL"), cliDeadlineMs);
    const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }))
      .finally(() => { clearTimeout(deadline); children.delete(child); });
    return { child, done, output: () => stdout };
  }
  async function json<T>(code: number, command: string, ...args: string[]): Promise<T> {
    const result = await launch(command, ...args).done;
    assert.equal(result.code, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  }
  async function beginAction() {
    const running = launch("handle", "--business", "standalone");
    await waitFor(async () => effects().length > 0, 3000, 20);
    liveActions.add(effects()[0]!.pid);
    return running;
  }
  function hold(effect: string, timeoutMs = 5000) {
    assert.ok(target.recovery?.allowed);
    target.recovery.timeoutMs = timeoutMs;
    target.recovery.args = [action, journal, effect, "0", gate];
  }
  async function state() {
    const result = await readTargetState("app", dir);
    assert.equal(result.status, "available");
    return result.state;
  }
  const business = (code: number, name = "standalone", command = "handle") =>
    json<DiagnosisReport>(code, command, "--business", name);
  const incidents = async () => (await json<{ incidents: IncidentRecord[] }>(0, "incidents", "--target", "app")).incidents;
  const status = async () => (await json<{ targets: TargetStatus[] }>(
    0, "status", "--target", "app")).targets[0]!;
  async function watchOnce(): Promise<IncidentRecord> {
    const watch = launch("watch", "--target", "app", "--all-records");
    await waitFor(async () => watch.output().includes("\n"), 4000, 20);
    watch.child.kill("SIGTERM");
    const result = await watch.done;
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout.split("\n")[0]!);
  }
  return { dir, target, standalone, composite, controls, effects, requests, configure, launch, launchCli,
    json, business, incidents, state, status, hold, beginAction, gate, liveActions, watchOnce };
}

test("confirmed CLI recovery finishes under its selected configuration while later commands use the replacement", async (t) => {
  const f = await fixture(t);
  f.controls.app = 200;
  f.target.probe.intervalMs = 30_000;
  f.hold("partial");
  await f.configure();
  const initial = f.launch("watch", "--target", "app", "--all-records");
  await waitFor(async () => initial.output().includes("\n"), 3000, 20);

  f.controls.app = 503;
  const pending = f.launchCli("handle", "--target", "app");
  await waitFor(async () => f.effects().length === 1, 3000, 20);
  f.liveActions.add(f.effects()[0]!.pid);
  initial.child.kill("SIGTERM");
  assert.equal((await initial.done).code, 0);

  const replacementConfig = join(f.dir, "replacement.json");
  await writeFile(replacementConfig, JSON.stringify({ targets: [{ ...f.target, recovery: undefined }] }));
  const replacement = f.launchCli("watch", "--config", replacementConfig);
  await waitFor(async () => {
    const status = await f.launchCli("status", "--runtime").done;
    return JSON.parse(status.stdout).watchers.some(({ configPath, status }: { configPath: string; status: string }) =>
      configPath === replacementConfig && status === "running");
  }, 3000, 20);
  f.controls.ready = 200;
  await writeFile(f.gate, "");
  const finished = await pending.done;
  assert.match(finished.stderr, /using active watch config: .*targets\.json/);
  assert.equal(JSON.parse(finished.stdout).evidence.action.exitCode, 0);
  f.liveActions.clear();

  f.controls.ready = 503;
  const next = await f.launchCli("handle", "--target", "app").done;
  assert.match(next.stderr, /using active watch config: .*replacement\.json/);
  assert.equal(JSON.parse(next.stdout).evidence.action, undefined);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial", "released"]);
  replacement.child.kill("SIGTERM");
  assert.equal((await replacement.done).code, 0);
});

function receipt(report: DiagnosisReport) {
  const writes = report.steps.filter(({ write }) => write !== undefined);
  assert.equal(writes.length, 1);
  return writes[0]!.write!;
}

test("business handle presents the same Write and verification in Human and JSON", async (t) => {
  for (const scenario of [
    { action: "completed", verification: "healthy", code: 0, effect: "app", ready: 204 },
    { action: "unknown", verification: "unhealthy", code: 1, effect: "partial", ready: 503 },
  ] as const) {
    const traces: Omit<ProbeRequest, "at">[][] = [];
    for (const format of ["--human", "--json"]) {
      await t.test(`${scenario.action} ${format}`, async (t) => {
        const f = await fixture(t);
        f.controls.ready = scenario.ready;
        assert.ok(f.target.verification?.probe && f.target.verification.probe.kind === undefined);
        f.target.verification.probe.expectedStatus = 204;
        if (scenario.action === "unknown") f.hold(scenario.effect, 1200);
        await f.configure();
        const args = ["--business", "standalone", format];
        const result = await f.launch("handle", ...args).done;
        assert.equal(result.code, scenario.code, result.stderr || result.stdout);
        assert.deepEqual(f.effects().map(({ effect }) => effect), [scenario.effect]);
        assert.equal((await f.state()).attemptTimestamps.length, 1);
        const requests = f.requests.map(({ path, count, status }) => ({ path, count, status }));
        assert.deepEqual(requests.filter(({ path }) => path === "/ready"), [{ path: "/ready", count: 1, status: scenario.ready }]);
        traces.push(requests);
        if (format === "--json") {
          const report = JSON.parse(result.stdout) as DiagnosisReport;
          const write = receipt(report);
          assert.equal(write.action, scenario.action);
          assert.ok(write.actionAt);
          assert.equal(write.verification?.verdict, scenario.verification);
          assert.equal(report.recovery, scenario.verification);
        } else {
          assert.match(result.stdout, new RegExp(`Write write:app \\[app\\]: ${scenario.action}`));
          assert.match(result.stdout, /Action result recorded at /);
          assert.match(result.stdout, new RegExp(`Independent verification: ${scenario.verification}`));
          assert.match(result.stdout, new RegExp(`Recovery verdict: ${scenario.verification}`));
        }
        if (scenario.action === "unknown") {
          assert.ok((await f.state()).actionReviewRequiredAt);
          const retry = await f.launch("handle", ...args).done;
          assert.equal(retry.code, 1, retry.stderr || retry.stdout);
          if (format === "--json") {
            const blocked = receipt(JSON.parse(retry.stdout));
            assert.equal(blocked.action, "not-started");
            assert.equal(blocked.reason, "action-review-required");
          } else {
            assert.match(retry.stdout, /Write write:app \[app\]: not-started \(action-review-required\)/);
            assert.doesNotMatch(retry.stdout, /Action result recorded at /);
          }
          assert.deepEqual(f.effects().map(({ effect }) => effect), [scenario.effect]);
          assert.equal((await f.state()).attemptTimestamps.length, 1);
          assert.equal(f.requests.filter(({ path }) => path === "/ready").length, 1);
        }
      });
    }
    assert.deepEqual(traces[0], traces[1]);
  }
});

for (const scenario of [
  { name: "standalone", effect: "app", exit: 0, ready: 503, action: "completed", verify: "unhealthy", recovery: "unhealthy", code: 1 },
  { name: "composite", effect: "app", exit: 7, ready: 204, action: "failed", verify: "healthy", recovery: "healthy", code: 0 },
  { name: "standalone", effect: "app", exit: 0, ready: 200, action: "completed", verify: "indeterminate", recovery: "indeterminate", code: 2 },
] as const) {
  test(`C2 CLI ${scenario.name}: action ${scenario.action}, independent verification ${scenario.verify}`, async (t) => {
    const f = await fixture(t);
    f.controls.peer = 503;
    f.controls.ready = scenario.ready;
    assert.ok(f.target.recovery?.allowed);
    f.target.recovery.args.splice(-2, 2, scenario.effect, String(scenario.exit));
    assert.ok(f.target.verification?.probe?.kind === undefined && f.target.verification?.probe);
    if (scenario.ready === 204) f.target.verification.probe.expectedStatus = 204;
    if (scenario.ready === 200) f.target.verification.probe.jsonEquals = [{ path: ["ok"], equals: true }];
    await f.configure();
    const report = await f.business(scenario.code, scenario.name);
    const write = receipt(report);
    assert.equal(write.action, scenario.action);
    assert.equal(write.verification?.verdict, scenario.verify);
    assert.equal(report.verdict, "healthy");
    assert.equal(report.recovery, scenario.recovery);
    assert.deepEqual(f.effects().map(({ effect }) => effect), ["app"]);
    const [incident] = await f.incidents();
    assert.equal(incident?.id, write.incidentId);
    assert.equal(write.verification?.reference, incident?.id);
    assert.equal(write.verification?.source, "supervisor-target-probe");
    assert.equal(incident?.evidence.action?.exitCode, scenario.exit);
    const verifyRequests = f.requests.filter(({ path }) => path === "/ready");
    assert.deepEqual(verifyRequests.map(({ count, status }) => [count, status]), [[1, scenario.ready]]);
    const before = report.steps.find(({ id, phase }) => id === "read:app" && phase === "before-write")!;
    const after = report.steps.find(({ id, phase }) => id === "read:app" && phase === "after-write")!;
    const trigger = report.steps.find(({ write }) => write !== undefined)!;
    assert.ok(before.evidenceId && after.evidenceId);
    assert.notEqual(before.evidenceId, after.evidenceId);
    assert.equal(trigger.evidenceId, before.evidenceId);
    for (const [read, verdict] of [[before, "unhealthy"], [after, "healthy"]] as const) {
      assert.equal(read.observer, "local");
      assert.equal(read.target, "app");
      const check = report.steps.find(({ id, phase }) => id === "app-health" && phase === read.phase);
      assert.equal(check?.evidenceId, read.evidenceId);
      assert.equal(check?.verdict, verdict);
    }
    const effectAt = f.effects()[0]!.at;
    assert.ok(Date.parse(before.at!) <= effectAt);
    assert.ok(effectAt <= verifyRequests[0]!.at);
    assert.ok(verifyRequests[0]!.at <= Date.parse(after.at!));
    assert.equal(f.requests.some(({ path }) => path === "/peer"), scenario.name === "composite");
  });
}

test("C2 CLI: a healthy peer, unknown input, and read-only diagnosis cause zero effects", async (t) => {
  const f = await fixture(t);
  await f.configure();
  assert.equal((await f.business(0, "composite")).verdict, "healthy");
  assert.equal((await f.business(1, "standalone", "diagnose")).steps.some(({ write }) => write), false);
  f.controls.app = 200;
  f.controls.unknown = true;
  assert.ok(f.target.probe.kind === undefined || f.target.probe.kind === "http");
  f.target.probe.jsonEquals = [{ path: ["ok"], equals: true }];
  await f.configure();
  const unknown = await f.business(2);
  assert.equal(unknown.verdict, "indeterminate");
  assert.equal(unknown.steps.some(({ write }) => write), false);
  assert.deepEqual(f.effects(), []);
  assert.deepEqual(await f.incidents(), []);
});

test("C2 CLI: cancellation during the first read never dispatches Write", async (t) => {
  const f = await fixture(t);
  f.controls.hang = true;
  await f.configure();
  const run = f.launch("handle", "--business", "standalone");
  await waitFor(async () => f.requests.length > 0, 3000, 20);
  run.child.kill("SIGTERM");
  const result = await run.done;
  assert.equal(result.code, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).stopReason, "cancelled");
  assert.deepEqual(f.effects(), []);
  assert.equal((await f.status()).lockStatus, "unlocked");
});

test("C2 CLI: SIGKILL leaves a durable unknown marker and a fresh process cannot retry", async (t) => {
  const f = await fixture(t);
  f.hold("partial");
  await f.configure();
  const first = await f.beginAction();
  const inFlight = await f.state();
  assert.ok(inFlight.lastUnknownAt && inFlight.openIncidentId && inFlight.actionReviewRequiredAt);
  assert.equal(inFlight.attemptTimestamps.length, 1);
  const duringAction = await f.status();
  assert.equal(duringAction.lockStatus, "held");
  const observation = duringAction.health.routine.observation;
  assert.ok(observation);
  assert.equal(observation.verdict, "unhealthy");
  assert.equal(observation.statusCode, 503);
  assert.equal(observation.source, "business");
  assert.equal(observation.at, inFlight.lastProbeAt);
  const request = f.requests.find(({ path, count, status }) => path === "/app" && count === 0 && status === 503);
  assert.ok(request);
  assert.ok(Date.parse(observation.at) >= request.at);
  assert.ok(Date.parse(observation.at) <= f.effects()[0]!.at);
  assert.deepEqual(duringAction.health.verification, { status: "not-observed", observation: null });
  assert.deepEqual(inFlight.lastHealthObservation, observation);
  assert.equal(receipt(await f.business(1)).action, "not-started");
  assert.equal(f.effects().length, 1);
  first.child.kill("SIGKILL");
  assert.equal((await first.done).signal, "SIGKILL");
  const requestsBeforeStatus = f.requests.length;
  const afterKill = await f.status();
  assert.equal(afterKill.lockStatus, "orphaned");
  assert.deepEqual(afterKill.health.routine.observation, observation);
  assert.deepEqual(afterKill.health.verification, duringAction.health.verification);
  assert.equal(afterKill.actionReviewRequiredAt, inFlight.actionReviewRequiredAt);
  assert.equal(f.requests.length, requestsBeforeStatus);
  assert.ok(f.requests.every(({ path }) => path !== "/ready"));
  const retry = receipt(await f.business(1));
  assert.equal(retry.action, "not-started");
  assert.equal(retry.incidentOutcome, "unknown");
  assert.equal(retry.reason, "action-review-required");
  const persisted = await f.state();
  assert.equal(persisted.lastUnknownAt, inFlight.lastUnknownAt);
  assert.equal(persisted.openIncidentId, inFlight.openIncidentId);
  assert.deepEqual(persisted.attemptTimestamps, inFlight.attemptTimestamps);
  assert.equal((await f.status()).lockStatus, "unlocked");
  await writeFile(f.gate, "");
  await waitFor(async () => f.effects().some(({ effect }) => effect === "released"), 3000, 20);
  f.liveActions.clear();
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial", "released"]);
});

test("C2 CLI: a damaged observation leaves its counterpart and all recovery guards effective", async (t) => {
  const f = await fixture(t);
  f.target.probe.intervalMs = 30_000;
  f.hold("partial");
  f.controls.ready = 204;
  assert.ok(f.target.verification?.probe && f.target.verification.probe.kind === undefined);
  f.target.verification.probe.expectedStatus = 204;
  f.target.guardrails = { maxAttempts: 1 };
  await f.configure();
  await writeFile(f.gate, "");
  const recovered = await f.json<IncidentRecord>(0, "handle", "--target", "app");
  assert.equal(recovered.outcome, "recovered");
  assert.equal(recovered.evidence.verification?.ok, true);
  const original = await f.state();
  assert.equal(original.attemptTimestamps.length, 1);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial", "released"]);
  const effects = f.effects();
  const good = await f.status();
  assert.equal(good.health.routine.observation?.verdict, "unhealthy");
  assert.equal(good.health.verification.observation?.verdict, "healthy");
  const actionReviewRequiredAt = new Date().toISOString();
  const pausedUntil = new Date(Date.now() + 600_000).toISOString();
  const guarded = { ...original, actionReviewRequiredAt, pausedUntil };
  const statePath = await saveTargetState(guarded, f.dir);

  for (const [field, removed, retained] of [
    ["lastHealthObservation", "routine", "verification"],
    ["lastVerificationObservation", "verification", "routine"],
  ] as const) {
    // Even an apparent healthy result must be discarded if its sample time is invalid.
    const damaged = { ...guarded, [field]: { ...guarded[field], verdict: "healthy", at: "invalid" } };
    const stored = JSON.stringify(damaged);
    await writeFile(statePath, stored);
    const degraded = await f.status();
    assert.equal(degraded.stateStatus, "available");
    assert.deepEqual(degraded.health[removed], { status: "not-observed", observation: null });
    assert.deepEqual(degraded.health[retained], good.health[retained]);
    assert.equal(degraded.control.pausedUntil, pausedUntil);
    assert.equal(degraded.control.paused, true);
    assert.equal(degraded.control.actionReviewRequiredAt, actionReviewRequiredAt);
    assert.deepEqual((await f.state()).attemptTimestamps, original.attemptTimestamps);
    assert.equal(readFileSync(statePath, "utf8"), stored);

    const paused = await f.json<IncidentRecord>(0, "handle", "--target", "app");
    assert.equal(paused.evidence.classification?.decision, "paused");
    assert.equal(paused.evidence.action, undefined);
    await f.json(0, "resume", "--target", "app");
    const held = await f.json<IncidentRecord>(1, "handle", "--target", "app");
    assert.equal(held.evidence.classification?.decision, "unknown_guard");
    assert.equal(held.evidence.actionReviewRequiredAt, actionReviewRequiredAt);
    assert.equal(held.evidence.action, undefined);
    assert.deepEqual((await f.state()).attemptTimestamps, original.attemptTimestamps);

    // Seed a separate budget-only case to verify enforcement without the two higher-priority guards.
    await writeFile(statePath, JSON.stringify({ ...damaged, pausedUntil: undefined, actionReviewRequiredAt: undefined }));
    const exhausted = await f.json<IncidentRecord>(1, "handle", "--target", "app");
    assert.equal(exhausted.evidence.classification?.decision, "budget_exhausted");
    assert.equal(exhausted.evidence.action, undefined);
    assert.deepEqual((await f.state()).attemptTimestamps, original.attemptTimestamps);
    assert.deepEqual(f.effects(), effects);
  }
});

for (const scenario of [
  { name: "cancel", effect: "partial", verify: "unhealthy", code: 2 },
  { name: "timeout", effect: "partial", verify: "unhealthy", code: 1 },
  { name: "timeout", effect: "partial", verify: "indeterminate", code: 1 },
] as const) {
  test(`C2 CLI: ${scenario.name} with ${scenario.verify} verification blocks a later Write`, async (t) => {
    const f = await fixture(t);
    f.hold(scenario.effect, scenario.name === "timeout" ? 1200 : 5000);
    if (scenario.verify === "indeterminate") {
      f.controls.ready = 200;
      assert.ok(f.target.verification?.probe?.kind === undefined && f.target.verification?.probe);
      f.target.verification.probe.jsonEquals = [{ path: ["ok"], equals: true }];
    }
    await f.configure();
    const run = await f.beginAction();
    if (scenario.name === "cancel") run.child.kill("SIGTERM");
    const result = await run.done;
    assert.equal(result.code, scenario.code, result.stderr || result.stdout);
    const report: DiagnosisReport = JSON.parse(result.stdout);
    const write = receipt(report);
    assert.equal(write.action, "unknown");
    assert.equal(write.verification?.verdict, scenario.verify);
    assert.equal(write.incidentOutcome, "unknown");
    assert.notEqual(report.recovery, "healthy");
    assert.equal((await f.status()).lockStatus, "unlocked");
    assert.throws(() => process.kill(f.effects()[0]!.pid, 0), { code: "ESRCH" });
    f.liveActions.clear();
    const state = await f.state();
    assert.ok(state.lastUnknownAt);
    assert.equal(state.attemptTimestamps.length, 1);
    assert.equal(receipt(await f.business(1)).action, "not-started");
    assert.deepEqual((await f.state()).attemptTimestamps, state.attemptTimestamps);
    assert.equal(f.effects().length, 1);
  });
}

test("C2 CLI: healthy target verification retains the review hold across business, target and watch", async (t) => {
  const f = await fixture(t);
  f.hold("ready", 1200);
  await f.configure();
  const first = await f.business(1);
  const write = receipt(first);
  assert.equal(write.action, "unknown");
  assert.equal(write.verification?.verdict, "healthy");
  assert.equal(write.incidentOutcome, "recovered");
  assert.equal(first.verdict, "unhealthy");
  assert.equal(first.recovery, "unhealthy");
  const state = await f.state();
  assert.equal(state.openIncidentId, undefined);
  assert.equal(state.lastUnknownAt, undefined);
  assert.equal(state.attemptTimestamps.length, 1);
  assert.equal(f.effects().length, 1);

  assert.ok(state.actionReviewRequiredAt);
  assert.equal((await f.status()).actionReviewRequiredAt, state.actionReviewRequiredAt);
  const blocked = receipt(await f.business(1));
  assert.equal(blocked.action, "not-started");
  assert.equal(blocked.incidentOutcome, "unknown");
  assert.equal(blocked.reason, "action-review-required");
  const target = await f.json<IncidentRecord>(1, "handle", "--target", "app");
  const watch = await f.watchOnce();
  for (const record of [target, watch]) {
    assert.equal(record.outcome, "unknown");
    assert.equal(record.evidence.classification?.decision, "unknown_guard");
    assert.equal(record.evidence.action, undefined);
  }
  const persisted = await f.state();
  assert.deepEqual(persisted.attemptTimestamps, state.attemptTimestamps);
  assert.equal(persisted.actionReviewRequiredAt, state.actionReviewRequiredAt);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["ready"]);
});

test("C2 CLI: rejects cross-target triggers and action arguments in the business declaration", async (t) => {
  const f = await fixture(t);
  for (const [write, message] of [
    [{ target: "peer", when: "app-health" }, /Test on the Write target/],
    [{ ...f.composite.write, args: ["peer"] }, /unknown field/],
  ] as const) {
    await f.configure([{ ...f.composite, write }]);
    const result = await f.launch("handle", "--business", "composite").done;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.deepEqual(f.effects(), []);
    assert.deepEqual(f.requests, []);
  }
});

test("C2 CLI: authorization, pause, dependency and attempt guards share persisted target state", async (t) => {
  const f = await fixture(t);
  const authorized = f.target.recovery;
  f.target.recovery = { kind: "restart", allowed: false };
  await f.configure();
  assert.equal(receipt(await f.business(1)).action, "not-started");
  assert.deepEqual(f.effects(), []);

  f.target.recovery = authorized;
  assert.ok(f.target.recovery?.allowed);
  f.target.recovery.args.splice(-2, 2, "partial", "0");
  f.target.guardrails = { maxAttempts: 1, cooldownMs: 5000 };
  f.target.dependsOn = ["peer"];
  await f.configure();
  await f.json(0, "pause", "--target", "app", "--ttl", "1m");
  assert.equal(receipt(await f.business(1)).action, "not-started");
  assert.equal((await f.incidents())[0]?.evidence.classification?.decision, "paused");
  await f.json(0, "resume", "--target", "app");
  f.controls.peer = 503;
  assert.equal(receipt(await f.business(1)).action, "not-started");
  assert.match((await f.incidents())[0]?.evidence.reason ?? "", /dependency|parent/i);
  assert.deepEqual(f.effects(), []);
  f.controls.peer = 200;

  assert.equal(receipt(await f.business(1)).action, "completed");
  assert.equal(receipt(await f.business(1)).action, "not-started");
  assert.equal((await f.incidents())[0]?.evidence.classification?.decision, "cooldown");
  // The attempt budget remains in force even after the cooldown no longer applies.
  await waitFor(async () => Date.now() >= Date.parse((await f.state()).cooldownUntil!), 6000);
  const blocked = await f.json<IncidentRecord>(1, "handle", "--target", "app");
  assert.equal(blocked.evidence.classification?.decision, "budget_exhausted");
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial"]);
});

for (const command of ["handle", "watch"]) {
  test(`C2 CLI: legacy ${command} --target still executes and verifies the authorized child`, async (t) => {
    const f = await fixture(t);
    f.controls.ready = 204;
    assert.ok(f.target.verification?.probe?.kind === undefined && f.target.verification?.probe);
    f.target.verification.probe.expectedStatus = 204;
    await f.configure();
    const record = command === "watch" ? await f.watchOnce()
      : await f.json<IncidentRecord>(0, command, "--target", "app");
    assert.equal(record.outcome, "recovered");
    assert.equal(record.evidence.action?.exitCode, 0);
    assert.equal(record.evidence.verification?.observed[0]?.status, 204);
    assert.deepEqual(f.effects().map(({ effect }) => effect), ["app"]);
    assert.equal((await f.status()).lockStatus, "unlocked");
  });
}

test("C2 Runtime: rejects untrusted parameters, reserves post-Write budget and rejects repeated Write", async (t) => {
  const f = await fixture(t);
  f.controls.ready = 204;
  assert.ok(f.target.verification?.probe?.kind === undefined && f.target.verification?.probe);
  f.target.verification.probe.expectedStatus = 204;
  const read = bindRead(f.target, "read:app");
  const check = bindTest(f.target, "app-health", "http-health", read.id);
  // The fixture holds /app at 503 until the child changes it. This trusted
  // confirmation keeps the test focused on the Runtime's decision boundary.
  const write = bindRegisteredWrite(f.target, check.id, [f.target], async () => "required", f.dir);
  const goal = { target: "business", mode: "all", testIds: [check.id] } as const;
  const choose: Decide = ({ evidence }) => ({
    id: evidence.length === 0 ? read.id : evidence.length === 1 ? check.id : write.id,
    reason: "C2 scripted decision",
  });
  const capabilities = [read, check, write];
  const insufficient = await runDiagnosis(goal, capabilities, choose, { maxSteps: 4 });
  assert.equal(insufficient.stopReason, "step-limit");
  const injected = await runDiagnosis(goal, capabilities, (input, signal) => {
    const decision = choose(input, signal);
    return input.evidence.length === 2 ? { ...decision, target: "peer", args: ["peer"] } : decision;
  });
  assert.equal(injected.stopReason, "write-blocked");
  assert.deepEqual(f.effects(), []);
  const repeat = await runDiagnosis(goal, capabilities, (input, signal) =>
    input.lastWrite ? { id: write.id, reason: "repeat after dispatch" } : choose(input, signal));
  assert.equal(repeat.stopReason, "write-blocked");
  assert.equal(receipt(repeat).action, "completed");
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["app"]);
});

test("C2 CLI: SIGKILL review hold survives healthy target incident closure and relapse", async (t) => {
  const f = await fixture(t);
  f.hold("partial");
  // The independently configured verifier must also pass to close the target.
  assert.ok(f.target.verification?.probe?.kind === undefined && f.target.verification?.probe);
  f.target.verification.probe.expectedStatus = 204;
  await f.configure();
  const first = await f.beginAction();
  const inFlight = await f.state();
  assert.ok(inFlight.actionReviewRequiredAt && inFlight.openIncidentId);
  assert.equal(inFlight.attemptTimestamps.length, 1);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial"]);
  first.child.kill("SIGKILL");
  assert.equal((await first.done).signal, "SIGKILL");
  assert.equal((await f.status()).lockStatus, "orphaned");

  f.controls.app = 200;
  f.controls.ready = 204;
  const closed = await f.json<IncidentRecord>(0, "handle", "--target", "app");
  assert.equal(closed.outcome, "resolved_externally");
  assert.equal(closed.evidence.resolvedIncidentId, inFlight.openIncidentId);
  assert.equal(closed.evidence.verification?.ok, true);
  assert.equal(closed.evidence.action, undefined);
  const healthy = await f.state();
  assert.equal(healthy.openIncidentId, undefined);
  assert.equal(healthy.lastUnknownAt, undefined);
  assert.equal(healthy.actionReviewRequiredAt, inFlight.actionReviewRequiredAt);
  assert.deepEqual(healthy.attemptTimestamps, inFlight.attemptTimestamps);
  assert.equal((await f.status()).lockStatus, "unlocked");

  await writeFile(f.gate, "");
  await waitFor(async () => f.effects().some(({ effect }) => effect === "released"), 3000, 20);
  f.liveActions.clear();
  f.controls.app = 503;
  f.controls.ready = 503;
  const blocked = receipt(await f.business(1));
  assert.equal(blocked.action, "not-started");
  assert.equal(blocked.incidentOutcome, "unknown");
  assert.equal(blocked.reason, "action-review-required");
  const relapsed = await f.state();
  assert.equal(relapsed.actionReviewRequiredAt, inFlight.actionReviewRequiredAt);
  assert.deepEqual(relapsed.attemptTimestamps, inFlight.attemptTimestamps);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial", "released"]);
});

test("C2 CLI: overall Runtime deadline cleans up an in-flight action and retains the review hold", async (t) => {
  // The real CLI uses a 15-second Runtime deadline. The harness's kill timer
  // and executor timeout are both later, and the fixture cannot exit on its own first.
  const f = await fixture(t, 23_000);
  f.hold("partial", 28_000);
  await f.configure();
  const started = performance.now();
  const run = await f.beginAction();
  const pid = f.effects()[0]!.pid;
  process.kill(pid, 0);
  const inFlight = await f.state();
  assert.ok(inFlight.actionReviewRequiredAt);
  assert.equal(inFlight.attemptTimestamps.length, 1);
  assert.equal((await f.status()).lockStatus, "held");

  const result = await run.done;
  const elapsed = performance.now() - started;
  assert.equal(result.signal, null);
  assert.equal(result.code, 2, result.stderr || result.stdout);
  assert.ok(elapsed >= 15_000, `CLI returned early after ${elapsed} ms`);
  const report: DiagnosisReport = JSON.parse(result.stdout);
  assert.equal(report.stopReason, "timeout");
  const write = receipt(report);
  assert.equal(write.action, "unknown");
  assert.equal(write.verification?.verdict, "unhealthy");
  assert.equal(write.incidentOutcome, "unknown");
  const [incident] = await f.incidents();
  assert.equal(incident?.id, write.incidentId);
  assert.equal(incident?.evidence.action?.error, "action cancelled");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  f.liveActions.clear();
  assert.equal((await f.status()).lockStatus, "unlocked");
  assert.equal((await f.status()).actionReviewRequiredAt, inFlight.actionReviewRequiredAt);

  const retry = receipt(await f.business(1));
  assert.equal(retry.action, "not-started");
  assert.equal(retry.incidentOutcome, "unknown");
  assert.equal(retry.reason, "action-review-required");
  const persisted = await f.state();
  assert.equal(persisted.actionReviewRequiredAt, inFlight.actionReviewRequiredAt);
  assert.deepEqual(persisted.attemptTimestamps, inFlight.attemptTimestamps);
  assert.deepEqual(f.effects().map(({ effect }) => effect), ["partial"]);
});
