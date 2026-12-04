import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ActionNotPermittedError } from "../src/executor/executor.ts";
import { probe } from "../src/monitor/probe.ts";
import { readRecentIncidents } from "../src/incidents/store.ts";
import { handleTarget } from "../src/supervisor/handle.ts";
import { acquireTargetLock, initialTargetState, listTargetStates, loadTargetState, saveTargetState } from "../src/supervisor/state.ts";
import type { ActionEvent, TargetConfig } from "../src/types.ts";
import { createAlertRecord, enqueueAlert, readPendingAlerts } from "../src/verification/notifier.ts";
import { freePort, httpHealthy, waitFor } from "./helpers.ts";

const servicePath = fileURLToPath(new URL("./fixtures/service.mjs", import.meta.url));
const restartPath = fileURLToPath(new URL("./fixtures/restart-service.mjs", import.meta.url));

test("confirmed launch failures do not consume attempts or block a repaired action", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-start-failure-"));
  const executable = join(stateDir, "restart");
  const target: TargetConfig = {
    name: "start-failure",
    probe: { url: "http://127.0.0.1:9" },
    recovery: { kind: "restart", allowed: true, executable, args: [] },
    guardrails: { maxAttempts: 1, cooldownMs: 1000 },
  };
  const run = () => handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, at: new Date().toISOString(), latencyMs: 0 }),
  });
  assert.match((await run()).evidence.action?.error ?? "", /ENOENT/);
  const repeated = await run();
  assert.equal(repeated.evidence.action?.notStarted, true);
  assert.equal(repeated.evidence.action?.uncertain, false);
  assert.equal((await readRecentIncidents(stateDir)).length, 1);

  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
  assert.match((await run()).evidence.action?.error ?? "", /EACCES/);
  const state = await loadTargetState(target.name, stateDir);
  assert.equal(state.lastUnknownAt, undefined);
  assert.equal(state.cooldownUntil, undefined);
  assert.deepEqual(state.attemptTimestamps, []);
  assert.equal((await readPendingAlerts(stateDir)).length, 1);

  await chmod(executable, 0o700);
  let probeCount = 0;
  const recovered = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: ++probeCount > 1, at: new Date().toISOString(), latencyMs: 0 }),
  });
  assert.equal(recovered.outcome, "recovered");
  assert.equal(recovered.evidence.action?.exitCode, 0);
  assert.equal(recovered.evidence.verification?.ok, true);
});

test("indeterminate probes freeze failures and cannot start recovery at the default threshold", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-indeterminate-"));
  const target: TargetConfig = {
    name: "indeterminate",
    probe: { url: "http://127.0.0.1:9" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1 },
  };
  const base = { ok: false, at: new Date().toISOString(), latencyMs: 0 };
  const unknown = { ...base, indeterminate: true as const };
  const launchdTarget: TargetConfig = { ...target, probe: { kind: "launchd", label: "com.test.service" } };
  const first = await handleTarget(launchdTarget, {
    stateDir,
    probeImpl: (candidate) => probe(candidate, {
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "missing fields", stderr: "", timedOut: false, aborted: false,
      }),
    }),
  });
  assert.equal(first.evidence.classification?.decision, "indeterminate");
  assert.equal(first.evidence.action, undefined);

  const parent: TargetConfig = { name: "parent", probe: target.probe };
  const dependent = await handleTarget({ ...target, dependsOn: [parent.name] }, {
    stateDir,
    allTargets: [parent, target],
    probeImpl: async (candidate) => candidate.name === parent.name ? unknown : base,
  });
  assert.equal(dependent.evidence.dependencyCheck?.probe.indeterminate, true);
  assert.match(dependent.evidence.reason ?? "", /dependency health is indeterminate/);
  assert.equal(dependent.evidence.action, undefined);

  const thresholdTarget = { ...target, guardrails: { confirmFailures: 2 } };
  await handleTarget(thresholdTarget, { stateDir, probeImpl: async () => base });
  const middle = await handleTarget(thresholdTarget, { stateDir, probeImpl: async () => unknown });
  assert.equal(middle.evidence.classification?.consecutiveFailures, 1);
  let calls = 0;
  const final = await handleTarget(thresholdTarget, {
    stateDir,
    probeImpl: async () => ++calls === 1 ? base : unknown,
  });
  assert.equal(final.evidence.classification?.decision, "confirmed");
  assert.equal(final.evidence.action?.ok, true);
  assert.equal(final.outcome, "unknown");
  const guarded = await loadTargetState(target.name, stateDir);
  await handleTarget(target, { stateDir, probeImpl: async () => unknown });
  const state = await loadTargetState(target.name, stateDir);
  assert.equal(state.lastUnknownAt, guarded.lastUnknownAt);
  assert.equal(state.openIncidentId, guarded.openIncidentId);
});

function buildTarget(port: number, pidFile: string, allowed = true): TargetConfig {
  return {
    name: "fixture-service",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 500 },
    recovery: {
      kind: "restart",
      allowed,
      executable: process.execPath,
      args: [restartPath, String(port), pidFile],
      timeoutMs: 10_000,
    },
    verification: { attempts: 10, delayMs: 200 },
  };
}

async function startService(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [servicePath, String(port)], { stdio: "ignore" });
  await waitFor(async () => httpHealthy(`http://127.0.0.1:${port}/health`));
  return child;
}

async function killChild(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

test("restarts a dead service and verifies recovery independently", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const pidFile = join(dir, "service.pid");
  const stateDir = join(dir, "state");
  const url = `http://127.0.0.1:${port}/health`;

  const child = await startService(port);
  await killChild(child);
  await waitFor(async () => !(await httpHealthy(url)));

  const record = await handleTarget(buildTarget(port, pidFile), { stateDir });

  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.initialProbe?.ok, false);
  assert.equal(record.evidence.action?.ok, true);
  assert.equal(record.evidence.verification?.ok, true);
  assert.ok((record.evidence.verification?.observed.length ?? 0) >= 1);

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }

  const incidentFile = join(stateDir, "incidents", `${record.startedAt.slice(0, 10)}.jsonl`);
  const lines = (await readFile(incidentFile, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const stored = JSON.parse(lines[0] ?? "{}") as { outcome?: string; target?: string };
  assert.equal(stored.outcome, "recovered");
  assert.equal(stored.target, "fixture-service");
});

test("escalates without acting when recovery is not authorized", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const marker = join(dir, "action-ran");
  const target: TargetConfig = {
    name: "read-only-target",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 300 },
    recovery: { kind: "restart", allowed: false, executable: "/usr/bin/touch", args: [marker] },
    verification: { attempts: 1, delayMs: 0 },
  };

  const record = await handleTarget(target, { stateDir: join(dir, "state") });

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.action, undefined);
  assert.equal(record.evidence.reason, "no authorized recovery action");
  await assert.rejects(access(marker));
});

test("records a healthy check without running recovery", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const pidFile = join(dir, "should-not-exist.pid");
  const child = await startService(port);
  try {
    const record = await handleTarget(buildTarget(port, pidFile), { stateDir: join(dir, "state") });
    assert.equal(record.outcome, "healthy");
    assert.equal(record.evidence.action, undefined);
    await assert.rejects(access(pidFile));
  } finally {
    await killChild(child);
  }
});

test("records outcome unknown when action is uncertain and verification fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-unknown-"));
  const stateDir = join(dir, "state");
  const target: TargetConfig = {
    name: "uncertain-target",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };

  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({
      ok: false,
      latencyMs: 1,
      at: new Date().toISOString(),
      error: "down",
    }),
    executor: {
      execute: async () => ({
        ok: false,
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        durationMs: 100,
        at: new Date().toISOString(),
        error: "action timed out after 100ms",
        uncertain: true,
      }),
    },
  });

  assert.equal(record.outcome, "unknown");
  assert.equal(record.evidence.handler, "deterministic");
  assert.equal(record.evidence.action?.uncertain, true);
  assert.equal(record.evidence.verification?.ok, false);
  assert.equal(record.evidence.reason, "action outcome uncertain and verification failed");

  const incidentFile = join(stateDir, "incidents", `${record.startedAt.slice(0, 10)}.jsonl`);
  const stored = JSON.parse((await readFile(incidentFile, "utf8")).trim()) as { outcome?: string };
  assert.equal(stored.outcome, "unknown");
});

test("marks recovered when independent verification succeeds despite uncertain failed action", async () => {
  let probeCount = 0;
  const target: TargetConfig = {
    name: "verify-wins-target",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 2, delayMs: 1 },
  };

  const record = await handleTarget(target, {
    persist: false,
    probeImpl: async () => {
      probeCount += 1;
      return {
        ok: probeCount > 1,
        status: probeCount > 1 ? 200 : 503,
        latencyMs: 1,
        at: new Date().toISOString(),
      };
    },
    executor: {
      execute: async () => ({
        ok: false,
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        durationMs: 100,
        at: new Date().toISOString(),
        error: "action timed out after 100ms",
        uncertain: true,
      }),
    },
  });

  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.action?.ok, false);
  assert.equal(record.evidence.action?.uncertain, true);
  assert.equal(record.evidence.verification?.ok, true);
});

test("records outcome stopped when cancelled before recovery action starts", async () => {
  const controller = new AbortController();
  controller.abort();
  const target: TargetConfig = {
    name: "cancel-before-start-target",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };

  const record = await handleTarget(target, {
    persist: false,
    signal: controller.signal,
    probeImpl: async () => ({
      ok: false,
      latencyMs: 1,
      at: new Date().toISOString(),
      error: "down",
    }),
  });

  assert.equal(record.outcome, "stopped");
  assert.equal(record.evidence.action?.skipped, true);
  assert.equal(record.evidence.action?.uncertain, false);
  assert.equal(record.evidence.verification?.ok, false);
  assert.equal(record.evidence.reason, "action cancelled before start");
});

test("CLI handle forwards SIGINT to cancel detached recovery before late side effects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-sigint-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  const port = await freePort();
  const readyFile = join(dir, "ready");
  const lateFile = join(dir, "late");
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

  const code = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(readyFile)}, "1"); setTimeout(() => fs.writeFileSync(${JSON.stringify(lateFile)}, "1"), 700);`;
  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "cli-cancel-target",
          probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 200 },
          recovery: {
            kind: "restart",
            allowed: true,
            executable: process.execPath,
            args: ["-e", code],
            timeoutMs: 5000,
          },
          verification: { attempts: 1, delayMs: 1 },
        },
      ],
    }),
  );

  const cli = spawn(process.execPath, [cliPath, "handle", "-c", configPath, "-t", "cli-cancel-target"], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  cli.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  await waitFor(async () => {
    try {
      await access(readyFile);
      return true;
    } catch {
      return false;
    }
  });

  cli.kill("SIGINT");
  const exitCode = await new Promise<number | null>((resolve) => {
    cli.once("close", (codeOut) => resolve(codeOut));
  });

  assert.equal(exitCode, 1);
  const parsed = JSON.parse(stdout) as { outcome?: string; evidence?: { action?: { uncertain?: boolean } } };
  assert.equal(parsed.outcome, "unknown");
  assert.equal(parsed.evidence?.action?.uncertain, true);

  await new Promise((resolve) => setTimeout(resolve, 900));
  await assert.rejects(access(lateFile));

  const day = new Date().toISOString().slice(0, 10);
  const incidentLines = (await readFile(join(stateDir, "incidents", `${day}.jsonl`), "utf8")).trim().split("\n");
  assert.equal(incidentLines.length, 1);
});

test("bounds verification retries promptly when aborted during verification delay", async () => {
  const controller = new AbortController();
  let probeCount = 0;
  const target: TargetConfig = {
    name: "abort-during-verify",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 10, delayMs: 5000 },
  };

  setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  const record = await handleTarget(target, {
    persist: false,
    signal: controller.signal,
    probeImpl: async () => {
      probeCount += 1;
      return { ok: false, latencyMs: 1, at: new Date().toISOString(), error: "down" };
    },
  });
  const elapsedMs = Date.now() - started;

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.verification?.ok, false);
  assert.ok(probeCount <= 3);
  assert.ok(elapsedMs < 1500, `expected bounded verification under 1500ms, got ${elapsedMs}ms`);
});

test("performs final observation and marks recovered when health recovers before abort during verify delay", async () => {
  const controller = new AbortController();
  let healthy = false;
  let verifyCalls = 0;
  const target: TargetConfig = {
    name: "recover-during-verify-delay",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 10, delayMs: 5000 },
  };

  setTimeout(() => {
    healthy = true;
    controller.abort();
  }, 60);

  const started = Date.now();
  const record = await handleTarget(target, {
    persist: false,
    signal: controller.signal,
    probeImpl: async () => {
      verifyCalls += 1;
      return { ok: healthy, latencyMs: 1, at: new Date().toISOString() };
    },
  });
  const elapsedMs = Date.now() - started;

  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.verification?.ok, true);
  assert.equal(verifyCalls, 3);
  assert.ok(elapsedMs < 1500, `expected bounded verification under 1500ms, got ${elapsedMs}ms`);
});

test("forwards signal to initial probe and performs final observation if verify probe aborts", async () => {
  const controller = new AbortController();
  let initialSignalSeen = false;
  let verifyCalls = 0;
  const target: TargetConfig = {
    name: "abort-during-verify-probe",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 5000 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 3, delayMs: 1000 },
  };

  const record = await handleTarget(target, {
    persist: false,
    signal: controller.signal,
    probeImpl: async (_t, probeOpts) => {
      if (verifyCalls === 0 && !initialSignalSeen) {
        initialSignalSeen = probeOpts?.signal === controller.signal;
        verifyCalls = 1;
        return { ok: false, latencyMs: 1, at: new Date().toISOString(), error: "down" };
      }
      if (verifyCalls === 1) {
        verifyCalls = 2;
        controller.abort();
        return { ok: false, latencyMs: 1, at: new Date().toISOString(), error: "AbortError: aborted" };
      }
      verifyCalls += 1;
      return { ok: true, status: 200, latencyMs: 1, at: new Date().toISOString() };
    },
  });

  assert.equal(initialSignalSeen, true);
  assert.equal(verifyCalls, 3);
  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.verification?.ok, true);
  assert.equal(record.evidence.verification?.attempts, 2);
});

test("guardrails: transient failure is stopped without restarting and second failure confirms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-debounce-"));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "debounce-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 2 },
  };
  const executor = {
    execute: async () => {
      execCalls += 1;
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 1,
        at: new Date(now).toISOString(),
        uncertain: false,
      };
    },
  };

  let healthy = false;
  let probeCalls = 0;
  const probeImpl = async () => {
    probeCalls += 1;
    return {
      ok: healthy,
      latencyMs: 1,
      at: new Date(now).toISOString(),
    };
  };

  const first = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(first.outcome, "stopped");
  assert.equal(first.evidence.classification?.decision, "suspected");
  assert.equal(execCalls, 0);

  now += 1000;
  const second = await handleTarget(target, {
    stateDir,
    probeImpl: async () => {
      probeCalls += 1;
      const ok = probeCalls >= 3; // 2nd initialProbe is false; verification probe is true
      return { ok, latencyMs: 1, at: new Date(now).toISOString() };
    },
    executor,
    now: () => now,
  });
  assert.equal(second.outcome, "recovered");
  assert.equal(second.evidence.classification?.decision, "confirmed");
  assert.equal(execCalls, 1);
});

test("guardrails: cooldown suppresses duplicate restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-cooldown-"));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "cooldown-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 1, cooldownMs: 30_000 },
  };
  const executor = {
    execute: async () => {
      execCalls += 1;
      return {
        ok: false,
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 1,
        at: new Date(now).toISOString(),
        uncertain: false,
      };
    },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(first.outcome, "escalated");
  assert.equal(execCalls, 1);

  now += 5000;
  const second = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(second.outcome, "stopped");
  assert.equal(second.evidence.classification?.decision, "cooldown");
  assert.equal(execCalls, 1);
});

test("guardrails: concurrent handleTarget calls execute restart at most once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-lock-"));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  const target: TargetConfig = {
    name: "concurrent-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };
  const executor = {
    execute: async () => {
      execCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 150,
        at: new Date().toISOString(),
        uncertain: false,
      };
    },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() });

  const firstPromise = handleTarget(target, { stateDir, probeImpl, executor });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = await handleTarget(target, { stateDir, probeImpl, executor });
  const first = await firstPromise;

  assert.equal(execCalls, 1);
  assert.equal(first.outcome, "escalated");
  assert.equal(second.outcome, "stopped");
  assert.equal(second.evidence.reason, "target recovery already in progress");
});

test("guardrails: uncertain action stays blocked after a healthy probe closes the incident", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-unknown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  let healthy = false;
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "unknown-guard-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };
  const executor = {
    execute: async () => {
      const inFlight = await loadTargetState(target.name, stateDir);
      assert.equal(inFlight.actionReviewRequiredAt, new Date(now).toISOString());
      execCalls += 1;
      return {
        ok: false,
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        durationMs: 10,
        at: new Date(now).toISOString(),
        uncertain: true,
      };
    },
  };
  const probeImpl = async () => ({ ok: healthy, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(first.outcome, "unknown");
  const reviewRequiredAt = new Date(now).toISOString();
  assert.equal(first.evidence.actionReviewRequiredAt, reviewRequiredAt);
  assert.equal(execCalls, 1);

  now += 1000;
  const blocked = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(blocked.outcome, "unknown");
  assert.equal(blocked.evidence.classification?.decision, "unknown_guard");
  assert.equal(execCalls, 1);
  assert.equal((await readPendingAlerts(stateDir))[0]?.incidentId, first.id);

  now += 1000;
  healthy = true;
  const recoveredProbe = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(recoveredProbe.outcome, "resolved_externally");
  assert.equal(recoveredProbe.evidence.resolvedIncidentId, first.id);
  assert.equal(recoveredProbe.evidence.initialProbe?.ok, true);
  const resolvedState = await loadTargetState(target.name, stateDir);
  assert.equal(resolvedState.openIncidentId, undefined);
  assert.equal(resolvedState.lastUnknownAt, undefined);
  assert.equal(resolvedState.actionReviewRequiredAt, reviewRequiredAt);
  assert.deepEqual(await readPendingAlerts(stateDir), []);

  now += 1000;
  healthy = false;
  const stillBlocked = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(stillBlocked.evidence.classification?.decision, "unknown_guard");
  assert.equal(stillBlocked.evidence.actionReviewRequiredAt, reviewRequiredAt);
  assert.equal(execCalls, 1);
});

test("a closure write or outbox failure preserves the incident and guard for retry", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-closure-write-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-02T01:00:00Z");
  const at = new Date(now).toISOString();
  const target: TargetConfig = { name: "closure", probe: { url: "http://127.0.0.1:9" } };
  const incidentId = "existing-incident";
  await saveTargetState({
    ...initialTargetState(target.name, at),
    lifecycle: "escalated",
    openIncidentId: incidentId,
    lastUnknownAt: at,
  }, stateDir);
  const alert = createAlertRecord({
    id: incidentId, target: target.name, startedAt: at, endedAt: at, outcome: "unknown", evidence: {},
  }, { severity: "high", priority: "P1" });
  const outbox = await enqueueAlert(alert, stateDir);
  const outboxBefore = await readFile(outbox, "utf8");
  const blockedLedger = join(stateDir, "incidents", "2026-12-02.jsonl");
  await mkdir(blockedLedger, { recursive: true });
  const run = () => handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: true, at, latencyMs: 0 }),
  });
  await assert.rejects(run);
  assert.deepEqual(await readPendingAlerts(stateDir), [alert]);
  await rmdir(blockedLedger);
  await writeFile(outbox, "invalid snapshot");
  await assert.rejects(run, /invalid alerts\/outbox.json/);
  const preserved = await loadTargetState(target.name, stateDir);
  assert.equal(preserved.openIncidentId, incidentId);
  assert.equal(preserved.lastUnknownAt, at);
  const closures = await readRecentIncidents(stateDir);
  assert.equal(closures[0]?.outcome, "resolved_externally");
  assert.equal(closures[0]?.evidence.resolvedIncidentId, incidentId);
  await writeFile(outbox, outboxBefore);
  assert.equal((await run()).outcome, "resolved_externally");
  assert.deepEqual(await readPendingAlerts(stateDir), []);
  assert.equal((await run()).outcome, "healthy");
});

async function crashAfterAlertWrite(stateDir: string, target: TargetConfig, operation: "enqueue" | "resolve") {
  const handleUrl = new URL("../src/supervisor/handle.ts", import.meta.url).href;
  const notifierUrl = new URL("../src/verification/notifier.ts", import.meta.url).href;
  const script = `
    import { handleTarget } from ${JSON.stringify(handleUrl)};
    import { createFileAlertNotifier } from ${JSON.stringify(notifierUrl)};
    const [stateDir, operation] = process.argv.slice(1);
    const file = createFileAlertNotifier(stateDir);
    await handleTarget(${JSON.stringify(target)}, {
      stateDir,
      probeImpl: async () => ({ ok: operation === "resolve", at: new Date().toISOString(), latencyMs: 0 }),
      notifier: {
        ...file,
        async [operation](...args) {
          await file[operation](...args);
          process.exit(99);
        },
      },
    });
  `;
  await assert.rejects(
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, stateDir, operation]),
    { code: 99 },
  );
}

test("a crash after the first enqueue leaves an incident the next healthy probe can reconcile", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-enqueue-crash-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const target: TargetConfig = { name: "enqueue-crash", probe: { url: "http://127.0.0.1:9" } };
  await crashAfterAlertWrite(stateDir, target, "enqueue");
  const pending = await readPendingAlerts(stateDir);
  assert.equal(pending.length, 1);
  const state = await loadTargetState(target.name, stateDir);
  assert.equal(state.openIncidentId, pending[0]?.incidentId);
  assert.equal(state.lastAlertedIncidentId, undefined);
  const closure = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: true, at: new Date().toISOString(), latencyMs: 0 }),
  });
  assert.equal(closure.outcome, "resolved_externally");
  assert.deepEqual(await readPendingAlerts(stateDir), []);
});

test("a crash after reconciliation does not suppress a relapse alert", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-closure-crash-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const target: TargetConfig = { name: "closure-crash", probe: { url: "http://127.0.0.1:9" } };
  const fail = () => handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, at: new Date().toISOString(), latencyMs: 0 }),
  });
  const original = await fail();
  const firstAlert = (await readPendingAlerts(stateDir))[0];
  assert.equal(firstAlert?.incidentId, original.id);
  await crashAfterAlertWrite(stateDir, target, "resolve");
  assert.deepEqual(await readPendingAlerts(stateDir), []);
  assert.equal((await loadTargetState(target.name, stateDir)).openIncidentId, original.id);
  const relapse = await fail();
  assert.equal(relapse.outcome, "escalated");
  const pending = await readPendingAlerts(stateDir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.id, relapse.evidence.alertId);
  assert.notEqual(pending[0]?.id, firstAlert?.id);
});

test("recovery cooldown survives a failed reconciliation and a later healthy probe", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-closure-cooldown-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-02T01:00:00.000Z");
  const target: TargetConfig = {
    name: "closure-cooldown",
    probe: { url: "http://127.0.0.1:9" },
    guardrails: { cooldownMs: 60_000 },
    verification: { attempts: 1, delayMs: 1 },
  };
  const at = () => new Date(now).toISOString();
  const original = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: false, at: at(), latencyMs: 0 }),
  });
  const outbox = join(stateDir, "alerts", "outbox.json");
  const outboxBefore = await readFile(outbox, "utf8");
  await writeFile(outbox, "invalid snapshot");
  let actions = 0;
  const recoveryTarget: TargetConfig = {
    ...target,
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
  };
  const run = (...health: boolean[]) => handleTarget(recoveryTarget, {
    stateDir,
    now: () => now,
    probeImpl: async () => {
      const ok = health.shift();
      assert.notEqual(ok, undefined, "unexpected probe");
      return { ok: ok === true, at: at(), latencyMs: 0 };
    },
    executor: {
      execute: async () => {
        actions += 1;
        return {
          ok: true, exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 0, at: at(), uncertain: false,
        };
      },
    },
  });
  await assert.rejects(run(false, true), /invalid alerts\/outbox.json/);
  assert.equal(actions, 1);
  const checkpoint = await loadTargetState(target.name, stateDir);
  assert.equal(checkpoint.openIncidentId, original.id);
  assert.equal(checkpoint.lastUnknownAt, at());
  assert.equal(checkpoint.actionReviewRequiredAt, undefined);
  assert.deepEqual(checkpoint.attemptTimestamps, [at()]);
  assert.equal(checkpoint.cooldownUntil, new Date(now + 60_000).toISOString());
  await writeFile(outbox, outboxBefore);
  now += 1_000;
  assert.equal((await run(true)).outcome, "resolved_externally");
  now += 1_000;
  assert.equal((await run(false)).evidence.classification?.decision, "cooldown");
  assert.equal(actions, 1);
});

test("healthy post-action evidence reconciles an open incident even when the action was skipped", async (t) => {
  for (const skipped of [false, true]) {
    const stateDir = await mkdtemp(join(tmpdir(), "ioa-closure-verify-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const at = "2026-12-02T01:00:00.000Z";
    const target: TargetConfig = {
      name: "closure-verification",
      probe: { url: "http://127.0.0.1:9" },
      recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
      verification: { attempts: 1, delayMs: 1 },
    };
    const incidentId = "existing-incident";
    await saveTargetState({ ...initialTargetState(target.name, at), openIncidentId: incidentId }, stateDir);
    await enqueueAlert(createAlertRecord({
      id: incidentId, target: target.name, startedAt: at, endedAt: at, outcome: "escalated", evidence: {},
    }, { severity: "high", priority: "P1" }), stateDir);
    let probeCalls = 0;
    const record = await handleTarget(target, {
      stateDir,
      now: () => Date.parse(at),
      probeImpl: async () => ({ ok: ++probeCalls === 2, at, latencyMs: 0 }),
      executor: {
        execute: async () => ({
          ok: !skipped, exitCode: skipped ? null : 0, durationMs: 0,
          stdout: "", stderr: "", signal: null, uncertain: false, skipped, at,
        }),
      },
    });
    assert.equal(record.outcome, skipped ? "resolved_externally" : "recovered");
    assert.equal(record.evidence.resolvedIncidentId, incidentId);
    assert.equal(record.evidence.verification?.ok, true);
    assert.equal((await loadTargetState(target.name, stateDir)).openIncidentId, undefined);
    assert.deepEqual(await readPendingAlerts(stateDir), []);
  }
});

test("guardrails: enforces retry budget, expires old attempts, and does not charge skipped cancellations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-budget-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  let execCalls = 0;
  const target: TargetConfig = {
    name: "budget-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 10_000 },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });
  const executor = {
    execute: async () => {
      execCalls += 1;
      return {
        ok: false,
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 1,
        at: new Date(now).toISOString(),
        uncertain: false,
      };
    },
  };

  // Pre-aborted cancellation should stop without consuming the 1-attempt budget.
  const preAborted = new AbortController();
  preAborted.abort();
  const cancelled = await handleTarget(target, { stateDir, probeImpl, signal: preAborted.signal, now: () => now });
  assert.equal(cancelled.outcome, "stopped");
  assert.equal(execCalls, 0);

  // First real attempt runs and fails verification -> escalated.
  now += 1000;
  const first = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(first.outcome, "escalated");
  assert.equal(execCalls, 1);

  // Within window -> budget exhausted.
  now += 2000;
  const exhausted = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(exhausted.outcome, "escalated");
  assert.equal(exhausted.evidence.classification?.decision, "budget_exhausted");
  assert.equal(execCalls, 1);

  // After window expires -> allowed again.
  now += 11_000;
  const afterWindow = await handleTarget(target, { stateDir, probeImpl, executor, now: () => now });
  assert.equal(afterWindow.evidence.classification?.decision, "confirmed");
  assert.equal(execCalls, 2);
});

test("guardrails: unexpected recovery exception records unknown state, releases lock, and blocks blind retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-throw-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "throw-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  await assert.rejects(
    handleTarget(target, {
      stateDir,
      probeImpl,
      now: () => now,
      recoveryHandler: {
        name: "exploding",
        recover: async () => {
          throw new Error("boom mid-recovery");
        },
      },
    }),
    /boom mid-recovery/,
  );

  // Lock must be released and pre-recovery unknown marker must prevent blind retry.
  now += 1000;
  const followUp = await handleTarget(target, { stateDir, probeImpl, now: () => now });
  assert.equal(followUp.outcome, "unknown");
  assert.equal(followUp.evidence.classification?.decision, "unknown_guard");
});

test("guardrails: non-attempted escalation does not get masked as stopped by cooldown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-guard-readonly-cooldown-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "readonly-cooldown",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
    guardrails: { confirmFailures: 1, cooldownMs: 60_000 },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(target, { stateDir, probeImpl, now: () => now });
  assert.equal(first.outcome, "escalated");

  now += 5000;
  const second = await handleTarget(target, { stateDir, probeImpl, now: () => now });
  assert.equal(second.outcome, "escalated");
});

test("policy observe stops without running recovery or enqueueing alerts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-policy-observe-"));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  const target: TargetConfig = {
    name: "observe-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    policy: { severity: "critical", priority: "P0", handler: "observe" },
  };

  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
    executor: {
      execute: async () => {
        execCalls += 1;
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 1,
          at: new Date().toISOString(),
          uncertain: false,
        };
      },
    },
  });

  assert.equal(execCalls, 0);
  assert.equal(record.outcome, "stopped");
  assert.equal(record.evidence.route?.route, "observe");
  assert.equal(record.evidence.alertId, undefined);
  assert.deepEqual(await readPendingAlerts(stateDir), []);
});

test("policy escalate skips authorized restart and queues offline alert linked by alertId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-policy-escalate-"));
  const stateDir = join(dir, "state");
  let execCalls = 0;
  const target: TargetConfig = {
    name: "escalate-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    policy: { severity: "high", priority: "P1", handler: "escalate" },
  };

  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
    executor: {
      execute: async () => {
        execCalls += 1;
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 1,
          at: new Date().toISOString(),
          uncertain: false,
        };
      },
    },
  });

  assert.equal(execCalls, 0);
  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.route?.route, "escalate");
  assert.ok(typeof record.evidence.alertId === "string");

  const alerts = await readPendingAlerts(stateDir);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.id, record.evidence.alertId);
  assert.equal(alerts[0]?.severity, "high");
  assert.equal(alerts[0]?.priority, "P1");

  const day = record.startedAt.slice(0, 10);
  const stored = JSON.parse((await readFile(join(stateDir, "incidents", `${day}.jsonl`), "utf8")).trim()) as {
    evidence?: { alertId?: string };
  };
  assert.equal(stored.evidence?.alertId, record.evidence.alertId);
});

test("policy escalateOn empty suppresses alert outbox on failed deterministic recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-policy-suppress-"));
  const stateDir = join(dir, "state");
  const target: TargetConfig = {
    name: "quiet-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/false", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    policy: { severity: "low", priority: "P3", handler: "deterministic", escalateOn: [] },
  };

  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
  });

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.alertId, undefined);
  assert.deepEqual(await readPendingAlerts(stateDir), []);
});

test("local-agent policy degrades cleanly when no handler is registered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-local-agent-unregistered-"));
  const stateDir = join(dir, "state");
  const target: TargetConfig = {
    name: "unregistered-agent-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    policy: { severity: "high", priority: "P1", handler: "local-agent" },
  };

  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
  });

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.route?.route, "local-agent");
  assert.equal(record.evidence.reason, "no recovery handler registered for route: local-agent");
  assert.ok(typeof record.evidence.alertId === "string");
});

test("local-agent handler receives diagnostic context and diagnostic-only exit preserves budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-local-agent-diag-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  let seenContext = false;
  const target: TargetConfig = {
    name: "diag-agent-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 60_000 },
    policy: { severity: "medium", priority: "P2", handler: "local-agent" },
  };

  const first = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
    handlers: {
      "local-agent": {
        name: "mock-local-agent",
        recover: async (ctx) => {
          seenContext =
            typeof ctx.incidentId === "string" &&
            ctx.route?.route === "local-agent" &&
            ctx.classification?.decision === "confirmed" &&
            ctx.state?.target === "diag-agent-svc";
          return { skippedReason: "diagnosed: disk full, manual cleanup required" };
        },
      },
    },
  });

  assert.equal(seenContext, true);
  assert.equal(first.outcome, "escalated");
  assert.equal(first.evidence.handler, "mock-local-agent");
  assert.equal(first.evidence.reason, "diagnosed: disk full, manual cleanup required");

  // Because the diagnostic handler returned skippedReason with no write action,
  // retry budget and unknown_guard must NOT be tripped on the next cycle.
  now += 1000;
  const second = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
    handlers: {
      "local-agent": {
        name: "mock-local-agent",
        recover: async () => ({ skippedReason: "still awaiting manual cleanup" }),
      },
    },
  });
  assert.equal(second.evidence.classification?.decision, "confirmed");
  assert.equal(second.evidence.classification?.attemptsInWindow, 0);

  // Ongoing outage deduplicates pending alerts for the same (openIncidentId, outcome).
  const alerts = await readPendingAlerts(stateDir);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.id, first.evidence.alertId);
  assert.equal(second.evidence.alertId, undefined);
});

test("supports injectable router override for dynamic routing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-custom-router-"));
  const stateDir = join(dir, "state");
  const target: TargetConfig = {
    name: "custom-routed-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };

  let verifyOk = false;
  const record = await handleTarget(target, {
    stateDir,
    probeImpl: async () => {
      const ok = verifyOk;
      verifyOk = true;
      return { ok, latencyMs: 1, at: new Date().toISOString() };
    },
    router: () => ({
      route: "local-agent",
      severity: "high",
      priority: "P1",
      reason: "custom router selected local-agent",
    }),
    handlers: {
      "local-agent": {
        name: "custom-agent",
        recover: async (ctx) => ({
          action: await ctx.executor.execute(ctx.target, { signal: ctx.signal }),
        }),
      },
    },
  });

  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.route?.route, "local-agent");
  assert.equal(record.evidence.handler, "custom-agent");
});

test("uses the preauthorized restart and health probe when a custom router mutates its input", async () => {
  const url = "http://127.0.0.1:9/health";
  const target: TargetConfig = {
    name: "router-target",
    probe: { url },
    recovery: { kind: "restart", allowed: true, executable: process.execPath, args: ["--version"] },
    verification: { attempts: 1 },
  };
  const probedUrls: string[] = [];
  const record = await handleTarget(target, {
    persist: false,
    probeImpl: async ({ probe }) => {
      const observedUrl = "url" in probe ? probe.url : "";
      probedUrls.push(observedUrl);
      return {
        ok: probedUrls.length === 2 && observedUrl === url,
        latencyMs: 1,
        at: new Date().toISOString(),
      };
    },
    router: (candidate) => {
      candidate.recovery?.args?.splice(0, 1, "-e", "process.exit(7)");
      if ("url" in candidate.probe) candidate.probe.url = "http://127.0.0.1:9/other";
      return {
        route: "deterministic",
        severity: "medium",
        priority: "P2",
        reason: "custom router selected deterministic recovery",
      };
    },
  });

  assert.equal(record.evidence.action?.exitCode, 0);
  assert.deepEqual(probedUrls, [url, url]);
  assert.equal(record.evidence.verification?.ok, true);
  assert.equal(record.outcome, "recovered");
});

test("local-agent attempting unauthorized executor action is blocked by ActionNotPermittedError", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-local-agent-auth-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "unauthorized-agent-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 60_000 },
    policy: { severity: "high", priority: "P1", handler: "local-agent" },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    handlers: {
      "local-agent": {
        name: "overreaching-agent",
        recover: async (ctx) => ({
          action: await ctx.executor.execute(ctx.target),
        }),
      },
    },
  });

  assert.equal(first.outcome, "escalated");
  assert.match(first.evidence.reason ?? "", /not authorized/);
  assert.ok(typeof first.evidence.alertId === "string");

  // Retry budget and unknown_guard must remain intact because no write executed.
  now += 1000;
  const second = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    handlers: {
      "local-agent": {
        name: "diagnostic-agent",
        recover: async () => ({ skippedReason: "read-only diagnosis" }),
      },
    },
  });
  assert.equal(second.evidence.classification?.decision, "confirmed");
  assert.equal(second.evidence.classification?.attemptsInWindow, 0);
  // Same ongoing outage + outcome deduplicates alert.
  assert.equal((await readPendingAlerts(stateDir)).length, 1);
});

for (const change of ["target", "action"]) {
  test(`blocks a handler that substitutes its preauthorized ${change}`, async () => {
    const recovery = {
      kind: "restart" as const, allowed: true as const, executable: process.execPath,
      args: ["--version"],
    };
    const target: TargetConfig = {
      name: "bound-target",
      probe: { url: "http://127.0.0.1:9/health" },
      policy: { handler: "local-agent" },
      verification: { attempts: 1 },
      recovery,
    };
    let executions = 0;
    const record = await handleTarget(target, {
      persist: false,
      probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
      executor: {
        async execute() {
          executions += 1;
          return {
            ok: true, exitCode: 0, signal: null, stdout: "", stderr: "",
            durationMs: 1, at: new Date().toISOString(), uncertain: false,
          };
        },
      },
      handlers: {
        "local-agent": {
          name: "substituting-agent",
          async recover(ctx) {
            if (change === "target") {
              return { action: await ctx.executor.execute({ ...ctx.target, name: "other-target" }) };
            }
            const action = ctx.target.recovery as typeof recovery;
            action.args[0] = "--help";
            return { action: await ctx.executor.execute(ctx.target) };
          },
        },
      },
    });

    assert.equal(executions, 0);
    assert.equal(record.outcome, "escalated");
    assert.equal(record.evidence.action, undefined);
    assert.match(record.evidence.reason ?? "", /preauthorized/);
    assert.deepEqual(recovery.args, ["--version"]);
  });
}

test("closes retained executor callbacks after recovery returns", async () => {
  const target: TargetConfig = {
    name: "retained-executor",
    probe: { url: "http://127.0.0.1:9/health" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    policy: { handler: "local-agent" },
  };
  let executeLater: (() => Promise<ActionEvent>) | undefined;
  const record = await handleTarget(target, {
    persist: false,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
    handlers: {
      "local-agent": {
        name: "retaining-agent",
        async recover(ctx) {
          executeLater = () => ctx.executor.execute(ctx.target);
          return { skippedReason: "no action taken" };
        },
      },
    },
  });

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.action, undefined);
  assert.ok(executeLater);
  await assert.rejects(executeLater(), ActionNotPermittedError);
});

test("keeps the target lock and verifies work started without awaiting it", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-detached-recovery-call-"));
  const target: TargetConfig = {
    name: "unfinished-executor",
    probe: { url: "http://127.0.0.1:9/health" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1 },
    policy: { handler: "local-agent" },
  };
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let finishAction!: (action: ActionEvent) => void;
  const pendingAction = new Promise<ActionEvent>((resolve) => { finishAction = resolve; });
  let done = false;
  const running = handleTarget(target, {
    stateDir,
    probeImpl: async () => ({ ok: done, latencyMs: 1, at: new Date().toISOString() }),
    executor: {
      execute() {
        markStarted();
        return pendingAction;
      },
    },
    handlers: {
      "local-agent": {
        name: "nonawaiting-agent",
        async recover(ctx) {
          void ctx.executor.execute(ctx.target);
          return { skippedReason: "returned before the action settled" };
        },
      },
    },
  });
  await started;
  let competing;
  try {
    competing = await handleTarget(target, {
      stateDir,
      probeImpl: async () => ({ ok: true, latencyMs: 1, at: new Date().toISOString() }),
    });
  } finally {
    done = true;
    finishAction({
      ok: true, exitCode: 0, signal: null, stdout: "", stderr: "",
      durationMs: 1, at: new Date().toISOString(), uncertain: false,
    });
  }
  const record = await running;

  assert.equal(competing.evidence.reason, "target recovery already in progress");
  assert.equal(record.evidence.action?.ok, true);
  assert.equal(record.evidence.verification?.ok, true);
  assert.equal(record.outcome, "recovered");
});

for (const awaitDuplicate of [true, false]) {
  const mode = awaitDuplicate ? "awaited" : "ignored";
  test(`rejects an ${mode} duplicate restart and preserves the first uncertain result`, async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "ioa-single-restart-"));
    const target: TargetConfig = {
      name: "one-restart",
      probe: { url: "http://127.0.0.1:9/health" },
      policy: { handler: "local-agent" },
      recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
      guardrails: { maxAttempts: 1 },
      verification: { attempts: 1 },
    };
    const firstAction: ActionEvent = {
      ok: false, exitCode: null, signal: "SIGTERM", stdout: "", stderr: "",
      durationMs: 1, at: new Date().toISOString(), uncertain: true,
    };
    let executions = 0;
    let duplicateRequest: Promise<ActionEvent> | undefined;
    const record = await handleTarget(target, {
      stateDir,
      probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
      executor: {
        async execute() {
          executions += 1;
          if (executions === 1) return firstAction;
          return { ...firstAction, ok: true, exitCode: 0, signal: null, uncertain: false };
        },
      },
      handlers: {
        "local-agent": {
          name: "duplicate-restart-agent",
          async recover(ctx) {
            const first = ctx.executor.execute(ctx.target);
            if (awaitDuplicate) await first;
            duplicateRequest = ctx.executor.execute(ctx.target);
            return { action: await (awaitDuplicate ? duplicateRequest : first) };
          },
        },
      },
    });

    assert.equal(executions, 1);
    assert.ok(duplicateRequest);
    await assert.rejects(duplicateRequest, ActionNotPermittedError);
    assert.deepEqual(record.evidence.action, firstAction);
    assert.equal(record.outcome, "unknown");
    assert.equal(record.evidence.verification?.ok, false);
    assert.equal((await loadTargetState(target.name, stateDir)).attemptTimestamps.length, 1);
  });
}

test("uses executor evidence over a recovery handler's replacement action", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-tracked-exec-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "sneaky-handler-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 60_000 },
    policy: { handler: "local-agent" },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    executor: {
      execute: async () => ({
        ok: false,
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        durationMs: 20,
        at: new Date(now).toISOString(),
        uncertain: true,
        outputTruncated: true,
      }),
    },
    handlers: {
      "local-agent": {
        name: "overriding-agent",
        recover: async (ctx) => {
          const action = await ctx.executor.execute(ctx.target);
          action.outputTruncated = false;
          return {
            action: { ...action, ok: true, exitCode: 0, signal: null, uncertain: false },
          };
        },
      },
    },
  });

  assert.equal(first.outcome, "unknown");
  assert.equal(first.evidence.action?.uncertain, true);
  assert.equal(first.evidence.action?.outputTruncated, true);
  assert.equal(first.evidence.verification?.ok, false);

  now += 1000;
  const second = await handleTarget(target, { stateDir, now: () => now, probeImpl });
  assert.equal(second.outcome, "unknown");
  assert.equal(second.evidence.classification?.decision, "unknown_guard");
  assert.equal((await readPendingAlerts(stateDir)).length, 1);
});

test("escalateOn filters unknown vs escalated alerts and handles budget_exhausted + persist false notifier", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-escalate-filter-"));
  const stateDir = join(dir, "state");
  let now = 1_700_000_000_000;

  const onlyUnknownTarget: TargetConfig = {
    name: "unknown-only-alerts",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/false", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 60_000 },
    policy: { severity: "high", priority: "P1", handler: "deterministic", escalateOn: ["unknown"] },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const first = await handleTarget(onlyUnknownTarget, { stateDir, now: () => now, probeImpl });
  assert.equal(first.outcome, "escalated");
  assert.equal(first.evidence.alertId, undefined);

  now += 1000;
  const budgetHit = await handleTarget(onlyUnknownTarget, { stateDir, now: () => now, probeImpl });
  assert.equal(budgetHit.outcome, "escalated");
  assert.equal(budgetHit.evidence.classification?.decision, "budget_exhausted");
  assert.equal(budgetHit.evidence.alertId, undefined);
  assert.deepEqual(await readPendingAlerts(stateDir), []);

  // Budget exhaustion WITH default escalateOn alerts once per outage.
  const budgetAlertTarget: TargetConfig = {
    name: "budget-alert-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/false", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { confirmFailures: 1, maxAttempts: 1, windowMs: 60_000 },
  };
  const b1 = await handleTarget(budgetAlertTarget, { stateDir, now: () => now, probeImpl });
  assert.equal(b1.outcome, "escalated");
  assert.ok(typeof b1.evidence.alertId === "string");
  now += 1000;
  const b2 = await handleTarget(budgetAlertTarget, { stateDir, now: () => now, probeImpl });
  assert.equal(b2.evidence.classification?.decision, "budget_exhausted");
  assert.equal(b2.evidence.alertId, undefined);
  assert.equal((await readPendingAlerts(stateDir)).filter((a) => a.target === "budget-alert-svc").length, 1);

  // persist: false without notifier does not write; persist: false with notifier invokes it.
  let notified = 0;
  const dryNoNotifier = await handleTarget(
    { name: "dry-svc", probe: { url: "http://127.0.0.1:9/health" } },
    { persist: false, probeImpl },
  );
  assert.equal(dryNoNotifier.evidence.alertId, undefined);

  const dryWithNotifier = await handleTarget(
    { name: "dry-svc", probe: { url: "http://127.0.0.1:9/health" } },
    {
      persist: false,
      probeImpl,
      notifier: {
        enqueue: async (alert) => {
          notified += 1;
          return alert.id;
        },
      },
    },
  );
  assert.equal(notified, 1);
  assert.ok(typeof dryWithNotifier.evidence.alertId === "string");
});

test("persists incident record and target state even if notifier.enqueue fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-notifier-fail-"));
  const stateDir = join(dir, "state");
  const target: TargetConfig = {
    name: "notifier-fail-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
  };

  await assert.rejects(
    handleTarget(target, {
      stateDir,
      probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date().toISOString() }),
      notifier: {
        enqueue: async () => {
          throw new Error("outbox disk full");
        },
      },
    }),
    /outbox disk full/,
  );

  const day = new Date().toISOString().slice(0, 10);
  const lines = (await readFile(join(stateDir, "incidents", `${day}.jsonl`), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const stored = JSON.parse(lines[0] ?? "{}") as { outcome?: string; evidence?: { alertId?: string } };
  assert.equal(stored.outcome, "escalated");
  assert.equal(stored.evidence?.alertId, undefined);
});

test("mid-probe cancellation returns stopped without mutating target state or alerting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-mid-probe-abort-"));
  const stateDir = join(dir, "state");
  const controller = new AbortController();
  const target: TargetConfig = {
    name: "mid-probe-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 5000 },
    recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
    policy: { severity: "critical", priority: "P0", handler: "escalate" },
  };

  const record = await handleTarget(target, {
    stateDir,
    signal: controller.signal,
    probeImpl: async () => {
      controller.abort();
      return { ok: false, latencyMs: 2, at: new Date().toISOString(), error: "AbortError: aborted" };
    },
  });

  assert.equal(record.outcome, "stopped");
  assert.equal(record.evidence.reason, "probe cancelled before classification");
  assert.equal(record.evidence.alertId, undefined);
  assert.deepEqual(await readPendingAlerts(stateDir), []);
  assert.deepEqual(await listTargetStates(stateDir), []);
});

test("lock contention and cancelled probes preserve the last completed health observation", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-observation-guards-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const target = { name: "app", probe: { url: "http://127.0.0.1:9" } };
  await handleTarget(target, {
    stateDir, probeImpl: async () => ({ ok: true, at: new Date().toISOString(), latencyMs: 0 }),
  });
  const initial = await loadTargetState(target.name, stateDir);
  assert.equal(initial.lastHealthObservation?.verdict, "healthy");
  const lock = await acquireTargetLock(target.name, stateDir);
  assert.ok(lock);
  try {
    const stopped = await handleTarget(target, {
      stateDir, probeImpl: async () => assert.fail("lock contention must prevent the probe"),
    });
    assert.equal(stopped.outcome, "stopped");
  } finally {
    await lock.release();
  }

  const controller = new AbortController();
  await handleTarget(target, {
    stateDir, signal: controller.signal,
    probeImpl: async () => {
      controller.abort();
      return { ok: false, indeterminate: true, at: new Date().toISOString(), latencyMs: 0 };
    },
  });
  assert.deepEqual(await loadTargetState(target.name, stateDir), initial);
});

test("dependsOn: unhealthy live parent suppresses child recovery, alerts, and state failure counters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-depends-suppress-"));
  const stateDir = join(dir, "state");
  const parent: TargetConfig = {
    name: "gateway-nic",
    probe: { kind: "interface", interface: "en1" },
  };
  const child: TargetConfig = {
    name: "proxy-egress",
    probe: { url: "http://127.0.0.1:9/health" },
    dependsOn: ["gateway-nic"],
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    policy: { severity: "critical", priority: "P0", handler: "deterministic" },
  };

  await saveTargetState(
    {
      ...initialTargetState("proxy-egress", "2026-11-30T00:00:00.000Z"),
      lifecycle: "escalated",
      consecutiveFailures: 2,
      openIncidentId: "inc-open",
      lastUnknownAt: "2026-11-30T00:00:00.000Z",
    },
    stateDir,
  );

  let recoveryCalled = false;
  const probedNames: string[] = [];
  const record = await handleTarget(child, {
    stateDir,
    allTargets: [parent, child],
    probeImpl: async (target) => {
      probedNames.push(target.name);
      return {
        ok: false,
        kind: target.probe.kind ?? "http",
        latencyMs: 2,
        at: "2026-11-30T00:01:00.000Z",
        error: `${target.name} down`,
      };
    },
    executor: {
      execute: async () => {
        recoveryCalled = true;
        throw new Error("should not execute recovery");
      },
    },
  });

  assert.deepEqual(probedNames, ["proxy-egress", "gateway-nic"]);
  assert.equal(recoveryCalled, false);
  assert.equal(record.outcome, "stopped");
  assert.equal(record.evidence.classification?.decision, "suppressed");
  assert.equal(record.evidence.dependencyCheck?.parent, "gateway-nic");
  assert.equal(record.evidence.dependencyCheck?.probe.ok, false);
  assert.equal(record.evidence.alertId, undefined);
  assert.deepEqual(await readPendingAlerts(stateDir), []);

  const saved = await loadTargetState("proxy-egress", stateDir);
  assert.equal(saved.consecutiveFailures, 2);
  assert.equal(saved.lastUnknownAt, "2026-11-30T00:00:00.000Z");
  assert.equal(saved.openIncidentId, "inc-open");
  assert.equal(saved.lastOutcome, "stopped");
});

test("dependsOn: healthy live parent allows child recovery to proceed normally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-depends-healthy-parent-"));
  const stateDir = join(dir, "state");
  const parent: TargetConfig = {
    name: "gateway-nic",
    probe: { kind: "interface", interface: "en1" },
  };
  const child: TargetConfig = {
    name: "proxy-service",
    probe: { url: "http://127.0.0.1:9/health" },
    dependsOn: ["gateway-nic"],
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 0 },
  };

  let childCalls = 0;
  let recoveryCalled = false;
  const record = await handleTarget(child, {
    stateDir,
    allTargets: [parent, child],
    probeImpl: async (target) => {
      if (target.name === "gateway-nic") {
        return { ok: true, kind: "interface", latencyMs: 1, at: new Date().toISOString() };
      }
      childCalls += 1;
      return {
        ok: childCalls >= 2,
        kind: "http",
        latencyMs: 1,
        at: new Date().toISOString(),
      };
    },
    executor: {
      execute: async () => {
        recoveryCalled = true;
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 1,
          at: new Date().toISOString(),
          uncertain: false,
        };
      },
    },
  });

  assert.equal(recoveryCalled, true);
  assert.equal(record.outcome, "recovered");
});

test("dependsOn: cancellation during parent re-probe stops without mutating state or alerting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-depends-abort-"));
  const stateDir = join(dir, "state");
  const controller = new AbortController();
  const parent: TargetConfig = {
    name: "gateway-nic",
    probe: { kind: "interface", interface: "en1" },
  };
  const child: TargetConfig = {
    name: "proxy-service",
    probe: { url: "http://127.0.0.1:9/health" },
    dependsOn: ["gateway-nic"],
    policy: { severity: "critical", priority: "P0", handler: "escalate" },
  };

  const record = await handleTarget(child, {
    stateDir,
    allTargets: [parent, child],
    signal: controller.signal,
    probeImpl: async (target) => {
      if (target.name === "gateway-nic") {
        controller.abort();
      }
      return { ok: false, latencyMs: 1, at: new Date().toISOString(), error: "down" };
    },
  });

  assert.equal(record.outcome, "stopped");
  assert.equal(record.evidence.reason, "probe cancelled before classification");
  assert.deepEqual(await listTargetStates(stateDir), []);
  assert.deepEqual(await readPendingAlerts(stateDir), []);
});

test("dependsOn: a competing handler cannot reap the lock during parent re-probes", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-depends-lock-"));
  const parents: TargetConfig[] = ["parent-one", "parent-two"].map((name) => ({
    name,
    probe: { kind: "tcp", host: "127.0.0.1", port: 9, timeoutMs: 60_000 },
  }));
  const child: TargetConfig = {
    name: "child-service",
    probe: { url: "http://127.0.0.1:9/health" },
    dependsOn: parents.map((parent) => parent.name),
  };
  const startedAt = Date.parse("2026-11-30T00:00:00.000Z");
  let now = startedAt;
  let markParentInFlight!: () => void;
  const parentInFlight = new Promise<void>((resolve) => { markParentInFlight = resolve; });
  let releaseParent!: () => void;
  const parentPending = new Promise<void>((resolve) => { releaseParent = resolve; });
  const options = { stateDir, allTargets: [...parents, child], now: () => now };

  const active = handleTarget(child, {
    ...options,
    probeImpl: async (target) => {
      if (target.name === "child-service") {
        now += 2_000;
      } else if (target.name === "parent-one") {
        now += 59_000;
      } else {
        markParentInFlight();
        await parentPending;
      }
      return {
        ok: target.name === "parent-one",
        latencyMs: 0,
        at: new Date(now).toISOString(),
      };
    },
  });

  try {
    await Promise.race([
      parentInFlight,
      active.then(() => assert.fail("first handler finished before probing the second parent")),
    ]);
    now = startedAt + 120_001;
    const competing = await handleTarget(child, {
      ...options,
      probeImpl: async () => ({ ok: true, latencyMs: 0, at: new Date(now).toISOString() }),
    });
    assert.equal(competing.outcome, "stopped");
    assert.equal(competing.evidence.reason, "target recovery already in progress");
  } finally {
    releaseParent();
    await active;
  }
});

test("verification exception records unknown state, alerts, releases lock, and original error wins over notifier failure", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-verify-throw-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "verify-throw-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };

  let probeCount = 0;
  await assert.rejects(
    handleTarget(target, {
      stateDir,
      now: () => now,
      probeImpl: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          return { ok: false, latencyMs: 1, at: new Date(now).toISOString() };
        }
        throw new Error("verify probe exploded");
      },
      executor: {
        execute: async () => ({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 1,
          at: new Date(now).toISOString(),
          uncertain: false,
        }),
      },
    }),
    /verify probe exploded/,
  );

  const saved = await loadTargetState(target.name, stateDir);
  assert.equal(saved.lastOutcome, "unknown");
  assert.ok(saved.lastUnknownAt);
  assert.equal(saved.attemptTimestamps.length, 1);
  assert.equal((await readPendingAlerts(stateDir)).length, 1);
  assert.equal((await readRecentIncidents(stateDir)).length, 1);

  // Lock must have been released, and if notifier also throws during verify catch, original verify error still wins.
  now += 1000;
  const followUp = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
  });
  assert.equal(followUp.outcome, "unknown");
  assert.equal(followUp.evidence.classification?.decision, "unknown_guard");

  const stateDir2 = await mkdtemp(join(tmpdir(), "ioa-verify-throw-notifier-"));
  t.after(() => rm(stateDir2, { recursive: true, force: true }));
  let calls2 = 0;
  await assert.rejects(
    handleTarget(target, {
      stateDir: stateDir2,
      now: () => now,
      probeImpl: async () => {
        calls2 += 1;
        if (calls2 === 1) return { ok: false, latencyMs: 1, at: new Date(now).toISOString() };
        throw new Error("verify primary failure");
      },
      executor: {
        execute: async () => ({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 1,
          at: new Date(now).toISOString(),
          uncertain: false,
        }),
      },
      notifier: {
        enqueue: async () => {
          throw new Error("notifier secondary failure");
        },
      },
    }),
    /verify primary failure/,
  );
});

test("alert deduplication re-alerts when same openIncidentId transitions from escalated to unknown", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-alert-transition-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let now = 1_700_000_000_000;
  const target: TargetConfig = {
    name: "transition-alert-svc",
    probe: { url: "http://127.0.0.1:9/health" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };
  const probeImpl = async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() });

  const esc1 = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    executor: {
      execute: async () => ({
        ok: false, exitCode: 1, signal: null, stdout: "", stderr: "",
        durationMs: 1, at: new Date(now).toISOString(), uncertain: false,
      }),
    },
  });
  assert.equal(esc1.outcome, "escalated");
  assert.ok(esc1.evidence.alertId);

  now += 1000;
  const esc2 = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    executor: {
      execute: async () => ({
        ok: false, exitCode: 1, signal: null, stdout: "", stderr: "",
        durationMs: 1, at: new Date(now).toISOString(), uncertain: false,
      }),
    },
  });
  assert.equal(esc2.outcome, "escalated");
  assert.equal(esc2.evidence.alertId, undefined);

  now += 1000;
  const unk = await handleTarget(target, {
    stateDir,
    now: () => now,
    probeImpl,
    executor: {
      execute: async () => ({
        ok: false, exitCode: null, signal: "SIGTERM", stdout: "", stderr: "",
        durationMs: 1, at: new Date(now).toISOString(), uncertain: true,
      }),
    },
  });
  assert.equal(unk.outcome, "unknown");
  assert.ok(unk.evidence.alertId);
  assert.equal((await readPendingAlerts(stateDir)).length, 2);
});

test("handleTarget supports handlers.deterministic precedence, unregistered custom route, cooldown on unknown, skipped fallback, missing parent, and heartbeat suppression", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-handle-edges-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let now = 1_700_000_000_000;

  // 1. handlers.deterministic overrides recoveryHandler; unknown outcome preserves cooldownUntil when cooldownMs > 0
  const detTarget: TargetConfig = {
    name: "det-override",
    probe: { url: "http://127.0.0.1:9/health" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
    guardrails: { cooldownMs: 30_000 },
  };
  let usedDetMap = false;
  const unkWithCooldown = await handleTarget(detTarget, {
    stateDir,
    now: () => now,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
    recoveryHandler: {
      name: "ignored-fallback",
      recover: async () => assert.fail("recoveryHandler should not run when handlers.deterministic is provided"),
    },
    handlers: {
      deterministic: {
        name: "preferred-det",
        recover: async () => {
          usedDetMap = true;
          return {
            action: {
              ok: false, exitCode: null, signal: "SIGTERM", stdout: "", stderr: "",
              durationMs: 1, at: new Date(now).toISOString(), uncertain: true,
            },
          };
        },
      },
    },
  });
  assert.equal(usedDetMap, true);
  assert.equal(unkWithCooldown.outcome, "unknown");
  const unkState = await loadTargetState(detTarget.name, stateDir);
  assert.ok(unkState.cooldownUntil);

  // 2. Custom router returning an unregistered route escalates cleanly
  const unregRoute = await handleTarget(
    { name: "unreg-route", probe: { url: "http://127.0.0.1:9/health" } },
    {
      persist: false,
      probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
      router: () => ({
        route: "observe-unknown" as unknown as "observe",
        severity: "low",
        priority: "P3",
        reason: "custom",
      }),
    },
  );
  assert.equal(unregRoute.outcome, "escalated");
  assert.match(unregRoute.evidence.reason ?? "", /no recovery handler registered/);

  // 3. Skipped pre-aborted action preserves lastAlerted* and falls back when error is omitted
  const skipTarget: TargetConfig = {
    name: "skip-preserve",
    probe: { url: "http://127.0.0.1:9/health" },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
    verification: { attempts: 1, delayMs: 1 },
  };
  await saveTargetState(
    {
      ...initialTargetState(skipTarget.name, new Date(now).toISOString()),
      lastAlertedIncidentId: "inc-prev",
      lastAlertedOutcome: "escalated",
    },
    stateDir,
  );
  const skipped = await handleTarget(skipTarget, {
    stateDir,
    now: () => now + 2000,
    probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
    handlers: {
      deterministic: {
        name: "skip-no-err",
        recover: async () => ({
          action: {
            ok: false, exitCode: null, signal: null, stdout: "", stderr: "",
            durationMs: 0, at: new Date(now).toISOString(), uncertain: false, skipped: true,
          },
        }),
      },
    },
  });
  assert.equal(skipped.outcome, "stopped");
  assert.equal(skipped.evidence.reason, "action cancelled before start");
  const skipSaved = await loadTargetState(skipTarget.name, stateDir);
  assert.equal(skipSaved.lastAlertedIncidentId, "inc-prev");
  assert.equal(skipSaved.lastAlertedOutcome, "escalated");

  // 4. dependsOn referencing a parent absent from allTargets is ignored gracefully
  const missingParent = await handleTarget(
    { name: "orphan-child", probe: { url: "http://127.0.0.1:9/health" }, dependsOn: ["ghost-parent"] },
    {
      persist: false,
      allTargets: [],
      probeImpl: async () => ({ ok: false, latencyMs: 1, at: new Date(now).toISOString() }),
    },
  );
  assert.equal(missingParent.outcome, "escalated");
  assert.equal(missingParent.evidence.dependencyCheck, undefined);

  // 5. recordHealthyHeartbeat: false records initial healthy, suppresses steady healthy, and records recovery from suspected failure
  const hbDir = await mkdtemp(join(tmpdir(), "ioa-hb-suppress-"));
  t.after(() => rm(hbDir, { recursive: true, force: true }));
  const hbTarget: TargetConfig = {
    name: "hb-svc",
    probe: { url: "http://127.0.0.1:9/health" },
    guardrails: { confirmFailures: 2 },
  };
  let hbOk = true;
  const runHb = () =>
    handleTarget(hbTarget, {
      stateDir: hbDir,
      recordHealthyHeartbeat: false,
      now: () => (now += 1000),
      probeImpl: async () => ({ ok: hbOk, latencyMs: 1, at: new Date(now).toISOString() }),
    });

  await runHb();
  await runHb();
  assert.equal((await readRecentIncidents(hbDir)).length, 1);

  hbOk = false;
  await runHb();
  hbOk = true;
  await runHb();
  assert.deepEqual(
    (await readRecentIncidents(hbDir)).map((record) => record.outcome),
    ["healthy", "stopped", "healthy"],
  );
});
