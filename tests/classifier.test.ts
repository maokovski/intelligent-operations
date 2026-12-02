import assert from "node:assert/strict";
import test from "node:test";
import { activeDeadline, classifyEvent } from "../src/supervisor/classifier.ts";
import { initialTargetState } from "../src/supervisor/state.ts";
import type { ProbeEvent, TargetConfig } from "../src/types.ts";

function buildTarget(guardrails?: TargetConfig["guardrails"]): TargetConfig {
  return {
    name: "classifier-target",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    guardrails,
  };
}

function probeResult(ok: boolean, nowMs: number): ProbeEvent {
  return {
    ok,
    status: ok ? 200 : 503,
    latencyMs: 1,
    at: new Date(nowMs).toISOString(),
  };
}

test("debounces transient failures until confirmFailures is reached and resets on healthy", () => {
  const target = buildTarget({ confirmFailures: 2 });
  const t0 = 1_700_000_000_000;
  const s0 = initialTargetState(target.name, new Date(t0).toISOString());

  const firstFail = classifyEvent({ target, state: s0, probe: probeResult(false, t0 + 1000), nowMs: t0 + 1000 });
  assert.equal(firstFail.decision, "suspected");
  assert.equal(firstFail.consecutiveFailures, 1);
  assert.equal(firstFail.nextState.lifecycle, "suspected");

  const recovered = classifyEvent({
    target,
    state: firstFail.nextState,
    probe: probeResult(true, t0 + 2000),
    nowMs: t0 + 2000,
  });
  assert.equal(recovered.decision, "healthy");
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.nextState.lifecycle, "idle");

  const fail1 = classifyEvent({
    target,
    state: recovered.nextState,
    probe: probeResult(false, t0 + 3000),
    nowMs: t0 + 3000,
  });
  assert.equal(fail1.decision, "suspected");

  const fail2 = classifyEvent({
    target,
    state: fail1.nextState,
    probe: probeResult(false, t0 + 4000),
    nowMs: t0 + 4000,
  });
  assert.equal(fail2.decision, "confirmed");
  assert.equal(fail2.consecutiveFailures, 2);
  assert.equal(fail2.nextState.lifecycle, "routing");
});

test("suppresses flapping restarts during active cooldown even after a brief healthy probe", () => {
  const target = buildTarget({ confirmFailures: 1, cooldownMs: 60_000 });
  const t0 = 1_700_000_000_000;
  const stateWithCooldown = {
    ...initialTargetState(target.name, new Date(t0).toISOString()),
    lifecycle: "cooldown" as const,
    cooldownUntil: new Date(t0 + 60_000).toISOString(),
  };

  const briefHealthy = classifyEvent({
    target,
    state: stateWithCooldown,
    probe: probeResult(true, t0 + 5000),
    nowMs: t0 + 5000,
  });
  assert.equal(briefHealthy.decision, "healthy");
  assert.equal(briefHealthy.nextState.lifecycle, "cooldown");
  assert.equal(briefHealthy.nextState.cooldownUntil, stateWithCooldown.cooldownUntil);

  const flappedDown = classifyEvent({
    target,
    state: briefHealthy.nextState,
    probe: probeResult(false, t0 + 10_000),
    nowMs: t0 + 10_000,
  });
  assert.equal(flappedDown.decision, "cooldown");
  assert.equal(flappedDown.nextState.lifecycle, "cooldown");

  const afterCooldown = classifyEvent({
    target,
    state: flappedDown.nextState,
    probe: probeResult(false, t0 + 61_000),
    nowMs: t0 + 61_000,
  });
  assert.equal(afterCooldown.decision, "confirmed");
  assert.equal(afterCooldown.nextState.cooldownUntil, undefined);
});

test("enforces sliding-window retry budget and expires old attempts", () => {
  const target = buildTarget({ confirmFailures: 1, maxAttempts: 2, windowMs: 10_000 });
  const t0 = 1_700_000_000_000;
  const state = {
    ...initialTargetState(target.name, new Date(t0).toISOString()),
    attemptTimestamps: [new Date(t0 - 8000).toISOString(), new Date(t0 - 2000).toISOString()],
  };

  const exhausted = classifyEvent({ target, state, probe: probeResult(false, t0), nowMs: t0 });
  assert.equal(exhausted.decision, "budget_exhausted");
  assert.equal(exhausted.attemptsInWindow, 2);

  const later = t0 + 3000; // t0 - 8000 is now 11_000ms old -> pruned
  const allowed = classifyEvent({ target, state, probe: probeResult(false, later), nowMs: later });
  assert.equal(allowed.decision, "confirmed");
  assert.equal(allowed.attemptsInWindow, 1);
});

test("blocks retries on unknown_guard until a healthy probe clears lastUnknownAt", () => {
  const target = buildTarget({ confirmFailures: 1 });
  const t0 = 1_700_000_000_000;
  const unknownState = {
    ...initialTargetState(target.name, new Date(t0).toISOString()),
    lifecycle: "escalated" as const,
    lastUnknownAt: new Date(t0).toISOString(),
    openIncidentId: "inc-1",
  };

  const blocked = classifyEvent({
    target,
    state: unknownState,
    probe: probeResult(false, t0 + 1000),
    nowMs: t0 + 1000,
  });
  assert.equal(blocked.decision, "unknown_guard");
  assert.equal(blocked.openIncidentId, "inc-1");

  const cleared = classifyEvent({
    target,
    state: blocked.nextState,
    probe: probeResult(true, t0 + 2000),
    nowMs: t0 + 2000,
  });
  assert.equal(cleared.decision, "healthy");
  assert.equal(cleared.nextState.lastUnknownAt, undefined);
  assert.equal(cleared.nextState.openIncidentId, undefined);
});

test("unknown_guard takes precedence over active cooldown and slight backward clock skew preserves attempts", () => {
  const target = buildTarget({ confirmFailures: 1, maxAttempts: 2, windowMs: 10_000 });
  const t0 = 1_700_000_000_000;
  const state = {
    ...initialTargetState(target.name, new Date(t0).toISOString()),
    cooldownUntil: new Date(t0 + 30_000).toISOString(),
    lastUnknownAt: new Date(t0).toISOString(),
    attemptTimestamps: [new Date(t0 + 500).toISOString()], // slightly ahead of t0 due to clock skew
  };

  const result = classifyEvent({
    target,
    state,
    probe: probeResult(false, t0),
    nowMs: t0,
  });
  assert.equal(result.decision, "unknown_guard");
  assert.equal(result.attemptsInWindow, 1);
  assert.equal(result.nextState.attemptTimestamps.length, 1);
});

test("an active pause observes healthy and failed probes without modifying existing guardrails", () => {
  const target = buildTarget({ confirmFailures: 1, maxAttempts: 1 });
  const nowMs = 1_700_000_000_000;
  const nowIso = new Date(nowMs).toISOString();
  const state = {
    ...initialTargetState(target.name, new Date(nowMs - 5000).toISOString()),
    lifecycle: "escalated" as const,
    consecutiveFailures: 3,
    attemptTimestamps: [new Date(nowMs - 600_000).toISOString(), nowIso],
    cooldownUntil: new Date(nowMs + 10_000).toISOString(),
    lastUnknownAt: nowIso,
    openIncidentId: "inc-1",
    lastOutcome: "unknown" as const,
    lastAlertedIncidentId: "inc-1",
    lastAlertedOutcome: "unknown" as const,
    pausedUntil: new Date(nowMs + 60_000).toISOString(),
  };

  for (const ok of [false, true]) {
    const result = classifyEvent({ target, state, probe: probeResult(ok, nowMs), nowMs });
    assert.equal(result.decision, "paused");
    assert.equal(result.pausedUntil, state.pausedUntil);
    assert.equal(result.openIncidentId, "inc-1");
    assert.equal(result.attemptsInWindow, 1);
    assert.deepEqual(result.nextState, { ...state, lastProbeAt: nowIso, updatedAt: nowIso });
  }
});

test("at pause expiry the usual classifier acts on the current health probe", () => {
  const target = buildTarget();
  const nowMs = 1_700_000_000_000;
  const nowIso = new Date(nowMs).toISOString();
  const state = {
    ...initialTargetState(target.name, nowIso),
    openIncidentId: "inc-1",
    lastUnknownAt: nowIso,
    pausedUntil: nowIso,
  };

  const startedWhilePaused = classifyEvent({
    target, state, probe: probeResult(false, nowMs), nowMs, probeStartedMs: nowMs - 1,
  });
  assert.equal(startedWhilePaused.decision, "paused");

  const failed = classifyEvent({ target, state, probe: probeResult(false, nowMs), nowMs });
  assert.equal(failed.decision, "unknown_guard");
  assert.equal(failed.nextState.pausedUntil, undefined);
  assert.equal(failed.nextState.openIncidentId, "inc-1");

  const healthy = classifyEvent({ target, state, probe: probeResult(true, nowMs), nowMs });
  assert.equal(healthy.decision, "healthy");
  assert.equal(healthy.nextState.pausedUntil, undefined);
  assert.equal(healthy.nextState.openIncidentId, undefined);
});

test("indeterminate probe freezes guardrails, pause precedes indeterminate, and invalid attempt timestamps are pruned", () => {
  const target = buildTarget({ confirmFailures: 2, maxAttempts: 2, windowMs: 10_000 });
  const nowMs = 1_700_000_000_000;
  const nowIso = new Date(nowMs).toISOString();
  const state = {
    ...initialTargetState(target.name, nowIso),
    consecutiveFailures: 1,
    openIncidentId: "inc-open",
    lastUnknownAt: nowIso,
    cooldownUntil: new Date(nowMs + 30_000).toISOString(),
    attemptTimestamps: ["not-a-timestamp", nowIso],
  };

  const withErr = classifyEvent({
    target,
    state,
    probe: { ok: false, indeterminate: true, latencyMs: 1, at: nowIso, error: "dns timeout" },
    nowMs,
  });
  assert.equal(withErr.decision, "indeterminate");
  assert.equal(withErr.reason, "dns timeout");
  assert.equal(withErr.consecutiveFailures, 1);
  assert.equal(withErr.attemptsInWindow, 1);
  assert.equal(withErr.openIncidentId, "inc-open");
  assert.equal(withErr.nextState.lastUnknownAt, nowIso);
  assert.equal(withErr.nextState.cooldownUntil, state.cooldownUntil);

  const withoutErr = classifyEvent({
    target,
    state,
    probe: { ok: false, indeterminate: true, latencyMs: 1, at: nowIso },
    nowMs,
  });
  assert.equal(withoutErr.reason, "probe could not determine health");

  const pausedFirst = classifyEvent({
    target,
    state: { ...state, pausedUntil: new Date(nowMs + 5000).toISOString() },
    probe: { ok: false, indeterminate: true, latencyMs: 1, at: nowIso },
    nowMs,
  });
  assert.equal(pausedFirst.decision, "paused");

  // Default clock path when nowMs is omitted
  const defaultClock = classifyEvent({ target, state: initialTargetState(target.name), probe: probeResult(true, Date.now()) });
  assert.equal(defaultClock.decision, "healthy");

  assert.equal(activeDeadline(undefined, nowMs), undefined);
  assert.equal(activeDeadline("not-a-date", nowMs), undefined);
  assert.equal(activeDeadline(nowIso, nowMs), undefined);
  assert.equal(activeDeadline(new Date(nowMs + 1).toISOString(), nowMs), new Date(nowMs + 1).toISOString());
});
