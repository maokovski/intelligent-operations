import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { handleTarget } from "../src/supervisor/handle.ts";
import { initialTargetState, loadTargetState, saveTargetState } from "../src/supervisor/state.ts";
import type { ProbeEvent, TargetConfig } from "../src/types.ts";
import { verifyRecovery } from "../src/verification/verify.ts";

function makeTarget(attempts = 3, delayMs = 20): TargetConfig {
  return {
    name: "verify-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    verification: { attempts, delayMs },
  };
}

function makeProbe(ok: boolean): ProbeEvent {
  return { ok, latencyMs: 1, at: new Date().toISOString(), ...(ok ? { status: 200 } : { error: "down" }) };
}

test("verifyRecovery succeeds on first attempt and after retry delay", async () => {
  let calls = 0;
  const firstTry = await verifyRecovery(makeTarget(1, 20), async () => {
    calls += 1;
    return makeProbe(true);
  });
  assert.equal(firstTry.ok, true);
  assert.equal(firstTry.attempts, 1);
  assert.equal(firstTry.observed.length, 1);
  assert.equal(calls, 1);

  let retryCalls = 0;
  const afterDelay = await verifyRecovery(makeTarget(3, 20), async () => {
    retryCalls += 1;
    return makeProbe(retryCalls === 2);
  });
  assert.equal(afterDelay.ok, true);
  assert.equal(afterDelay.attempts, 2);
  assert.equal(afterDelay.observed.length, 2);
});

test("verifyRecovery uses the explicit probe even for the final observation after cancellation", async () => {
  const target = makeTarget();
  const configuredProbe = { kind: "tcp" as const, host: "127.0.0.1", port: 9876 };
  target.verification = { ...target.verification, probe: configuredProbe };
  const monitorProbe = target.probe;
  const abort = new AbortController();
  let calls = 0;
  const result = await verifyRecovery(target, async (candidate) => {
    assert.equal(candidate.name, target.name);
    assert.equal(candidate.probe, configuredProbe);
    if (++calls === 1) {
      abort.abort();
      return makeProbe(false);
    }
    return makeProbe(true);
  }, { signal: abort.signal });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(target.probe, monitorProbe);
});

test("verifyRecovery exhausts attempts with real delay and handles delayMs 0", async () => {
  let calls = 0;
  const exhausted = await verifyRecovery(makeTarget(3, 10), async () => {
    calls += 1;
    return makeProbe(false);
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.attempts, 3);
  assert.equal(exhausted.observed.length, 3);
  assert.equal(calls, 3);

  let zeroDelayCalls = 0;
  const zeroDelay = await verifyRecovery(makeTarget(2, 0), async () => {
    zeroDelayCalls += 1;
    return makeProbe(false);
  });
  assert.equal(zeroDelay.ok, false);
  assert.equal(zeroDelay.attempts, 2);
  assert.equal(zeroDelayCalls, 2);
});

test("verifyRecovery runs one final observation on pre-aborted, mid-probe abort, and mid-delay abort", async () => {
  for (const ok of [true, false]) {
    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;
    const res = await verifyRecovery(
      makeTarget(5, 1000),
      async () => {
        calls += 1;
        return makeProbe(ok);
      },
      { signal: preAborted.signal },
    );
    assert.equal(res.ok, ok);
    assert.equal(res.attempts, 1);
    assert.equal(calls, 1);
  }

  const midProbe = new AbortController();
  let midProbeCalls = 0;
  const midProbeRes = await verifyRecovery(
    makeTarget(5, 1000),
    async () => {
      midProbeCalls += 1;
      if (midProbeCalls === 1) {
        midProbe.abort();
        return makeProbe(false);
      }
      return makeProbe(true);
    },
    { signal: midProbe.signal },
  );
  assert.equal(midProbeRes.ok, true);
  assert.equal(midProbeRes.attempts, 2);

  const midDelay = new AbortController();
  let midDelayCalls = 0;
  setTimeout(() => midDelay.abort(), 20);
  const started = Date.now();
  const midDelayRes = await verifyRecovery(
    makeTarget(5, 5000),
    async () => {
      midDelayCalls += 1;
      return makeProbe(midDelayCalls === 2);
    },
    { signal: midDelay.signal },
  );
  assert.equal(midDelayRes.ok, true);
  assert.equal(midDelayRes.attempts, 2);
  assert.ok(Date.now() - started < 1000);
});

async function serveRecoveryChecks(t: TestContext, status: (path: string) => number) {
  const server = createServer((request, response) => response.writeHead(status(request.url ?? "")).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("keeps an open incident when a skipped action cannot establish explicit recovery", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-explicit-skipped-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const requests: string[] = [];
  let live = false;
  const origin = await serveRecoveryChecks(t, (path) => {
    requests.push(path);
    return path === "/ready" || live ? 200 : 503;
  });
  const target: TargetConfig = {
    name: "skipped-explicit-recovery",
    probe: { url: origin + "/live" },
    verification: { attempts: 1, probe: { url: origin + "/ready" } },
    recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
  };
  await saveTargetState({
    ...initialTargetState(target.name),
    lifecycle: "escalated",
    openIncidentId: "active-incident",
    lastOutcome: "escalated",
    lastAlertedIncidentId: "active-incident",
    lastAlertedOutcome: "escalated",
  }, stateDir);
  const controller = new AbortController();
  controller.abort();
  const stopped = await handleTarget(target, { stateDir, signal: controller.signal });
  assert.equal(stopped.outcome, "stopped");
  assert.equal(stopped.evidence.action?.skipped, true);
  assert.equal(stopped.evidence.verification, undefined);
  assert.deepEqual(requests, ["/live"]);
  const open = await loadTargetState(target.name, stateDir);
  assert.equal(open.openIncidentId, "active-incident");
  assert.equal(open.lastAlertedIncidentId, "active-incident");
  assert.deepEqual(open.attemptTimestamps, []);
  assert.equal(open.lastUnknownAt, undefined);

  live = true;
  const resolution = await handleTarget(target, { stateDir });
  assert.equal(resolution.outcome, "resolved_externally");
  assert.equal(resolution.evidence.resolvedIncidentId, "active-incident");
  assert.equal(resolution.evidence.verification?.ok, true);
  assert.deepEqual(requests, ["/live", "/live", "/ready"]);
});

test("a healthy routine observation resets the failure streak even when explicit verification fails", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-explicit-streak-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const marker = join(stateDir, "action");
  const liveResponses = [503, 503, 200, 503];
  const origin = await serveRecoveryChecks(t, (path) => path === "/live" ? liveResponses.shift() ?? 503 : 503);
  const target: TargetConfig = {
    name: "explicit-recovery-failure-streak",
    probe: { url: origin + "/live" },
    verification: { attempts: 1, probe: { url: origin + "/ready" } },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'run')", marker],
    },
    guardrails: { confirmFailures: 2, windowMs: 1000 },
  };
  let nowMs = Date.now();
  const attemptAt = new Date(nowMs).toISOString();
  await saveTargetState({
    ...initialTargetState(target.name),
    attemptTimestamps: [new Date(nowMs - 500).toISOString()],
  }, stateDir);
  const handle = () => handleTarget(target, { stateDir, now: () => nowMs });
  assert.equal((await handle()).evidence.classification?.decision, "suspected");
  const failure = await handle();
  assert.equal(failure.outcome, "escalated");
  assert.equal(failure.evidence.action?.ok, true);
  assert.equal(failure.evidence.verification?.ok, false);

  nowMs += 600;
  const unresolved = await handle();
  assert.equal(unresolved.outcome, "stopped");
  assert.equal(unresolved.evidence.verification?.ok, false);
  const after = await loadTargetState(target.name, stateDir);
  assert.equal(after.openIncidentId, failure.id);
  assert.equal(after.consecutiveFailures, 0);
  assert.deepEqual(after.attemptTimestamps, [attemptAt]);

  const nextFailure = await handle();
  assert.equal(nextFailure.evidence.classification?.decision, "suspected");
  assert.equal(nextFailure.evidence.classification?.consecutiveFailures, 1);
  assert.equal(nextFailure.evidence.action, undefined);
  assert.equal(await readFile(marker, "utf8"), "run");
});
