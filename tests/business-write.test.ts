import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateConfig } from "../src/config.ts";
import { handleBusiness } from "../src/diagnostics/business.ts";
import type { BoundWrite } from "../src/diagnostics/runtime.ts";
import { bindRegisteredWrite } from "../src/tools/binding.ts";
import { readRecentIncidents } from "../src/incidents/store.ts";
import { acquireTargetLock, readTargetState, setTargetPause } from "../src/supervisor/state.ts";
import type { BusinessConfig, IncidentRecord, TargetConfig, WriteConfirmation } from "../src/types.ts";
import { waitFor } from "./helpers.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ioa-business-write-"));
  const marker = join(directory, "actions");
  const baseline = { healthy: false, unknown: false, parent: 200, healthStatuses: [] as (number | "hang" | "unknown")[] };
  const server = createServer((req, res) => {
    const state = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    if (req.url === "/parent") return res.writeHead(baseline.parent).end();
    if (req.url === "/ready") return res.writeHead(state.includes("ready") ? 200 : 503).end();
    if (req.url === "/unknown" || baseline.unknown) return res.writeHead(200).end(" ".repeat(70_000));
    const status = baseline.healthStatuses.shift() ?? (baseline.healthy || state.includes("app") ? 200 : 503);
    if (status === "unknown") return res.writeHead(200).end(" ".repeat(70_000));
    if (status !== "hang") res.writeHead(status).end('{"ok":true}');
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  function target(name = "service", effect = "app ready", exit = 0): TargetConfig {
    return {
      name,
      probe: { url: url + "/health", jsonEquals: [{ path: ["ok"], equals: true }] },
      verification: { attempts: 1, probe: { url: url + "/ready" } },
      recovery: {
        kind: "restart", allowed: true, executable: process.execPath,
        args: ["-e", "require('node:fs').appendFileSync(process.argv[1], process.argv[2]); process.exit(Number(process.argv[3]));",
          marker, effect + "\n", String(exit)],
      },
    };
  }
  function business(name = "service", mode: BusinessConfig["mode"] = "all"): BusinessConfig {
    return {
      name: "application", mode, write: { target: name, when: "app-health" },
      checks: [{ id: "app-health", target: name, test: "http-health" }, { id: "response", target: name, test: "http-response" }],
    };
  }
  const run = (selected = target(), declaration = business(selected.name), targets = [selected], signal?: AbortSignal) => {
    const config = validateConfig({ targets, businesses: [declaration] });
    return handleBusiness(config.businesses![0]!, config.targets,
      (target, requires, targets, confirm) => bindRegisteredWrite(target, requires, targets, confirm, directory), { signal });
  };
  return { directory, marker, baseline, target, business, run, url };
}

test("business Write rebinds the same tools, refreshes evidence, and stays absent from diagnose", async (t) => {
  const f = await fixture(t);
  const target = f.target();
  const config = join(f.directory, "config.json");
  await writeFile(config, JSON.stringify({ targets: [target], businesses: [f.business()] }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const invoke = (command: string, extraEnv: NodeJS.ProcessEnv = {}) => promisify(execFile)(process.execPath,
    [cli, command, "--config", config, "--business", "application"], {
      env: { ...process.env, IOA_STATE_DIR: f.directory, ...extraEnv },
    });
  await assert.rejects(invoke("diagnose"), { code: 1 });
  await assert.rejects(invoke("handle", { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9" }), (error: unknown) => {
    const { code, stdout } = error as { code: unknown; stdout: string };
    const report = JSON.parse(stdout) as Awaited<ReturnType<typeof f.run>>;
    assert.equal(code, 2);
    assert.equal(report.stopReason, "proxy-enabled");
    assert.equal(report.verdict, "indeterminate");
    assert.deepEqual(report.steps, []);
    return true;
  });
  assert.equal(existsSync(f.marker), false);
  assert.deepEqual(await readRecentIncidents(f.directory), []);

  assert.equal((await f.run(target, f.business(target.name, "any"))).stopReason, "goal-satisfied");
  f.baseline.healthy = true;
  assert.equal((await f.run()).steps.some(({ write }) => write), false);
  f.baseline.healthy = false;
  f.baseline.unknown = true;
  assert.equal((await f.run()).verdict, "indeterminate");
  assert.equal(existsSync(f.marker), false);
  f.baseline.unknown = false;

  const { stdout } = await invoke("handle");
  const report = JSON.parse(stdout) as Awaited<ReturnType<typeof f.run>>;
  assert.equal(report.recovery, "healthy");
  assert.deepEqual(report.steps.map(({ id }) => id),
    ["read:service", "app-health", "write:service", "read:service", "app-health", "response"]);
  const [before, after] = report.steps.filter(({ id }) => id === "app-health");
  assert.equal(before?.phase, "before-write");
  assert.equal(after?.phase, "after-write");
  assert.notEqual(before?.evidenceId, after?.evidenceId);
  assert.equal(report.steps[2]?.evidenceId, before?.evidenceId);
  assert.equal(after?.evidenceId, report.steps[3]?.evidenceId);
  assert.equal(await readFile(f.marker, "utf8"), "app ready\n");
  const receipt = report.steps[2]?.write;
  assert.equal(receipt?.verification?.source, "supervisor-target-probe");
  assert.equal(receipt?.verification?.reference, receipt?.incidentId);
  const incident = (await readRecentIncidents(f.directory))[0];
  assert.equal(receipt?.verification?.at, incident?.evidence.verification?.observed.at(-1)?.at);
  assert.ok(receipt?.actionAt && receipt.verification && report.steps[3]?.at);
  assert.ok(receipt.actionAt <= receipt.verification.at && receipt.verification.at <= report.steps[3].at);

  await rm(f.marker);
  const other = await f.run(f.target("other", "app ready second", 3));
  const write = other.steps.find((step) => step.write)?.write;
  assert.equal(write?.action, "failed");
  assert.equal(other.recovery, "healthy");
  assert.equal(await readFile(f.marker, "utf8"), "app ready second\n");
  assert.equal((await readRecentIncidents(f.directory, { target: "other" }))[0]?.id, write?.incidentId);
});

test("the business entry point composes a different Write adapter through the same contract", async (t) => {
  const f = await fixture(t);
  const target = f.target();
  delete target.recovery;
  const business = f.business();
  let calls = 0;
  const bind = (bound: TargetConfig, requires: string, _targets: readonly TargetConfig[],
    confirm: (signal: AbortSignal) => Promise<WriteConfirmation>, _stateDir?: string): BoundWrite => ({
    id: "fixture:set-ready",
    target: bound.name,
    requires,
    kind: "write",
    question: "Can the fixture switch to ready?",
    async run(signal) {
      signal.throwIfAborted();
      assert.equal(await confirm(signal), "required");
      calls++;
      await writeFile(f.marker, "app ready");
      const actionAt = new Date().toISOString();
      const ready = await fetch(f.url + "/ready", { signal });
      return { action: "completed", actionAt, adapterDetail: "fixture-only", verification: {
        verdict: ready.ok ? "healthy" : "unhealthy", source: "fixture-ready-probe", at: new Date().toISOString(),
      } };
    },
  });

  await assert.rejects(handleBusiness(business, [target], (...args) =>
    ({ ...bind(...args), requires: "response" })), /does not match the business binding/);
  await assert.rejects(handleBusiness(business, [target], (...args) =>
    ({ ...bind(...args), target: "other" })), /does not match the business binding/);
  assert.equal(calls, 0);
  const report = await handleBusiness(business, [target], bind);
  assert.equal(calls, 1);
  assert.equal(report.recovery, "healthy");
  assert.equal(report.steps[2]?.id, "fixture:set-ready");
  assert.equal(report.steps[2]?.write?.verification?.verdict, "healthy");
  assert.doesNotMatch(JSON.stringify(report), /fixture-only/);
  assert.ok(report.steps.some(({ id, phase }) => id === "app-health" && phase === "after-write"));
  assert.deepEqual(await readRecentIncidents(f.directory), []);

  for (const invalidVerification of [{ verdict: "passed" }, { at: new Date(0).toISOString() }]) {
    await rm(f.marker);
    const invalid = await handleBusiness(business, [target], (...args) => ({
      ...bind(...args),
      async run(signal) {
        const result = await bind(...args).run(signal);
        return { ...result, verification: { ...result.verification, ...invalidVerification } as never };
      },
    }));
    assert.equal(invalid.verdict, "healthy");
    assert.equal(invalid.recovery, "indeterminate");
    assert.equal(invalid.steps[2]?.outcome, "failed");
    assert.equal(invalid.steps[2]?.write?.action, "unknown");
  }
});

for (const { mode, when, health, expected, confirmation } of [
  { mode: "all", when: "response", health: ["hang", 503, 503, 503], expected: "unhealthy", confirmation: "not-needed" },
  { mode: "any", when: "app-health", health: ["hang", 503, 503, 503], expected: "healthy", confirmation: "not-needed" },
  { mode: "all", when: "app-health", health: [503, 200, 200], expected: "healthy", confirmation: undefined },
  { mode: "all", when: "app-health", health: [503, 503, "unknown", "unknown"], expected: "indeterminate", confirmation: "indeterminate" },
  { mode: "all", when: "app-health", health: [503, 503, "unknown", 503], expected: "unhealthy", confirmation: "indeterminate" },
] as const) {
  const reason = confirmation === "indeterminate" ? "prerequisites-indeterminate" : "no-longer-needed";
  test(`rechecks ${mode}/${when} after ${reason}, yielding ${expected} with zero actions`, async (t) => {
    const f = await fixture(t);
    f.baseline.healthStatuses.push(...health);
    const target = { ...f.target(), probe: {
      url: f.url + "/health", timeoutMs: 250, jsonEquals: [{ path: ["ok"], equals: true }],
    } };
    const business = f.business(target.name, mode);
    business.write = { target: target.name, when };

    const report = await f.run(target, business);
    const proposal = report.steps.find(({ write }) => write);
    assert.equal(proposal?.write?.action, "not-started");
    assert.equal(proposal?.write?.reason, reason);
    assert.equal(report.phase, "recheck");
    assert.equal(report.verdict, expected);
    assert.equal(report.recovery, undefined);
    assert.equal(existsSync(f.marker), false);
    const state = await readTargetState(target.name, f.directory);
    assert.equal(state.status, "available");
    assert.deepEqual(state.status === "available" && state.state.attemptTimestamps, []);
    const [before, recheck] = report.steps.filter(({ id }) => id === "read:service");
    assert.equal(before?.phase, "before-write");
    assert.equal(recheck?.phase, "recheck");
    assert.notEqual(before?.evidenceId, recheck?.evidenceId);
    assert.ok(report.checks.every(({ evidenceId }) => evidenceId === undefined || evidenceId === recheck?.evidenceId));
    const [incident] = await readRecentIncidents(f.directory);
    assert.equal(incident?.evidence.action, undefined);
    assert.equal(incident?.evidence.initialProbe?.status, health[1]);
    assert.equal(incident?.evidence.recoveryConfirmation, confirmation);
  });
}

for (const [effect, verification, business, recovery] of [
  ["app", "unhealthy", "healthy", "unhealthy"],
  ["ready", "healthy", "unhealthy", "unhealthy"],
  ["app", "indeterminate", "healthy", "indeterminate"],
] as const) {
  test(`records supervisor ${verification} independently from business ${business}`, async (t) => {
    const f = await fixture(t);
    const target = f.target("service", effect);
    if (verification === "indeterminate") {
      target.verification!.probe = { url: f.url + "/unknown", jsonEquals: [{ path: ["ok"], equals: true }] };
    }
    const report = await f.run(target);
    const result = report.steps.find(({ write }) => write)?.write;
    assert.equal(result?.action, "completed");
    assert.equal(result?.verification?.verdict, verification);
    assert.equal(report.verdict, business);
    assert.equal(report.recovery, recovery);
    assert.equal(report.stopReason, "policy-stopped");
  });
}

test("business Write uses the target authorization, lock, debounce, pause, dependencies, and attempt budget", async (t) => {
  const f = await fixture(t);
  const target = f.target();
  assert.equal((await f.run(target, f.business(), [target], AbortSignal.abort())).stopReason, "cancelled");
  assert.equal(existsSync(f.marker), false);
  const assertBlocked = async (selected: TargetConfig, targets = [selected]) => {
    const report = await f.run(selected, f.business(), targets);
    const write = report.steps.find((step) => step.write)?.write;
    assert.equal(write?.action, "not-started");
    assert.equal(write?.reason, "guard-blocked");
    assert.equal(report.phase, "before-write");
    assert.equal(existsSync(f.marker), false);
  };
  await assertBlocked({ ...target, recovery: { kind: "restart", allowed: false } });
  await setTargetPause(target.name, 60_000, f.directory);
  await assertBlocked(target);
  await setTargetPause(target.name, null, f.directory);
  const lock = await acquireTargetLock(target.name, f.directory);
  assert.ok(lock);
  try {
    await assertBlocked(target);
  } finally {
    await lock.release();
  }
  f.baseline.parent = 503;
  const child = { ...target, dependsOn: ["parent"] };
  await assertBlocked(child, [child, { name: "parent", probe: { url: f.url + "/parent" } }]);
  const guarded = { ...f.target("guarded"), guardrails: { confirmFailures: 2, maxAttempts: 1, cooldownMs: 5000 } };
  const business = f.business("guarded");
  assert.equal((await f.run(guarded, business)).steps.find(({ write }) => write)?.write?.action, "not-started");
  assert.equal(existsSync(f.marker), false);
  assert.equal((await f.run(guarded, business)).recovery, "healthy");
  await rm(f.marker);
  assert.equal((await f.run(guarded, business)).steps.find(({ write }) => write)?.write?.action, "not-started");
  assert.equal((await readRecentIncidents(f.directory))[0]?.evidence.classification?.decision, "cooldown");
  // Use a separate target to exercise budget exhaustion after a known failed recovery.
  const budgeted = { ...f.target("budgeted", "no-change"), guardrails: { maxAttempts: 1 } };
  assert.equal((await f.run(budgeted)).recovery, "unhealthy");
  await rm(f.marker);
  assert.equal((await f.run(budgeted)).steps.find(({ write }) => write)?.write?.action, "not-started");
  assert.equal((await readRecentIncidents(f.directory))[0]?.evidence.classification?.decision, "budget_exhausted");
  assert.equal(existsSync(f.marker), false);
});

test("business Write validation rejects mismatched triggers, caller parameters and remote verification", async (t) => {
  const f = await fixture(t);
  const target = f.target();
  const business = f.business();
  const check = (binding: unknown, targets = [target]) => validateConfig({
    targets, businesses: [{ ...business, write: binding }],
  });
  assert.throws(() => check({ target: "other", when: "app-health" }, [target, f.target("other")]), /Test on the Write target/);
  assert.throws(() => check({ ...business.write, args: [] }), /unknown field/);
  const remote = { ...target, verification: { probe: { url: "http://192.0.2.1/health" } } };
  assert.throws(() => check(business.write, [remote]), /literal loopback IP/);
});

for (const stop of ["cancel", "action timeout"] as const) {
  test(`business Write preserves unknown effects after ${stop} and blocks blind retries`, async (t) => {
    const f = await fixture(t);
    const target = f.target();
    target.recovery = {
      kind: "restart", allowed: true, executable: process.execPath, timeoutMs: stop === "cancel" ? 5000 : 500,
      args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'started'); setInterval(() => {}, 1000);", f.marker],
    };
    const controller = new AbortController();
    const pending = f.run(target, f.business(), [target], controller.signal);
    if (stop === "cancel") {
      await waitFor(async () => existsSync(f.marker));
      controller.abort();
    }
    const report = await pending;
    assert.equal(report.steps.find(({ write }) => write)?.write?.action, "unknown");
    if (stop === "cancel") assert.equal(report.stopReason, "cancelled");
    assert.equal(await readFile(f.marker, "utf8"), "started");
    const state = await readTargetState(target.name, f.directory);
    assert.equal(state.status, "available");
    assert.ok(state.status === "available" && state.state.lastUnknownAt);
    const retry = await f.run(target);
    assert.equal(retry.steps.find(({ write }) => write)?.write?.action, "not-started");
    assert.equal(await readFile(f.marker, "utf8"), "started");
  });
}

test("unknown action with healthy target verification blocks all three CLI entry points", async (t) => {
  const f = await fixture(t);
  const target = f.target();
  target.recovery = {
    kind: "restart", allowed: true, executable: process.execPath, timeoutMs: 500,
    args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000);", f.marker],
  };
  const config = join(f.directory, "targets.json");
  await writeFile(config, JSON.stringify({ targets: [target], businesses: [f.business()] }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const env = { ...process.env, IOA_STATE_DIR: f.directory };
  async function failedHandle(...args: string[]): Promise<string> {
    try {
      await promisify(execFile)(process.execPath, [cli, "handle", "--config", config, ...args], { env, timeout: 5000 });
    } catch (error) {
      const { code, stdout } = error as { code: unknown; stdout: string };
      assert.equal(code, 1);
      return stdout;
    }
    assert.fail("expected the unhealthy business or guarded target to exit 1");
  }

  const businessArgs = ["--business", "application"];
  const first = JSON.parse(await failedHandle(...businessArgs)) as Awaited<ReturnType<typeof f.run>>;
  const action = first.steps.find((step) => step.write)?.write;
  assert.equal(action?.action, "unknown");
  assert.equal(action?.reason, "action-review-required");
  assert.equal(action?.verification?.verdict, "healthy");
  assert.equal(action?.incidentOutcome, "recovered");
  assert.equal(first.verdict, "unhealthy");

  const retry = JSON.parse(await failedHandle(...businessArgs)) as Awaited<ReturnType<typeof f.run>>;
  const blocked = retry.steps.find((step) => step.write)?.write;
  assert.equal(blocked?.action, "not-started");
  assert.equal(blocked?.reason, "action-review-required");
  const direct = JSON.parse(await failedHandle("--target", target.name)) as IncidentRecord;
  assert.equal(direct.evidence.classification?.decision, "unknown_guard");
  assert.equal(direct.evidence.action, undefined);

  const child = spawn(process.execPath, [cli, "watch", "--config", config, "--target", target.name], { env });
  const closed = once(child, "close");
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  try {
    await waitFor(async () => stdout.includes("\n"));
    const watched = JSON.parse(stdout.split("\n")[0]!) as IncidentRecord;
    assert.equal(watched.evidence.classification?.decision, "unknown_guard");
    assert.equal(watched.evidence.action, undefined);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }

  assert.equal(await readFile(f.marker, "utf8"), "ready");
  const state = await readTargetState(target.name, f.directory);
  assert.equal(state.status, "available");
  assert.ok(state.status === "available" && state.state.actionReviewRequiredAt);
  assert.equal(state.state.attemptTimestamps.length, 1);
});
