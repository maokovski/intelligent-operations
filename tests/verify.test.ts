import assert from "node:assert/strict";
import test from "node:test";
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
