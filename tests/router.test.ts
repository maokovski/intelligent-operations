import assert from "node:assert/strict";
import test from "node:test";
import { routeIncident } from "../src/supervisor/router.ts";
import type { TargetConfig } from "../src/types.ts";

function baseTarget(overrides: Partial<TargetConfig> = {}): TargetConfig {
  return {
    name: "router-svc",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    ...overrides,
  };
}

test("defaults to medium/P2 deterministic when authorized and escalate when unauthorized", () => {
  const denied = routeIncident(baseTarget());
  assert.deepEqual(denied, {
    route: "escalate",
    severity: "medium",
    priority: "P2",
    reason: "no authorized recovery action",
  });

  const allowed = routeIncident(
    baseTarget({ recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] } }),
  );
  assert.deepEqual(allowed, {
    route: "deterministic",
    severity: "medium",
    priority: "P2",
    reason: "authorized deterministic recovery",
  });
});

test("high priority P0 never overrides observe-only policy or grants restart permission", () => {
  const observe = routeIncident(
    baseTarget({
      recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
      policy: { severity: "critical", priority: "P0", handler: "observe" },
    }),
  );
  assert.deepEqual(observe, {
    route: "observe",
    severity: "critical",
    priority: "P0",
    reason: "policy configured to observe only",
  });

  const unauthorizedP0 = routeIncident(
    baseTarget({
      recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
      policy: { severity: "critical", priority: "P0", handler: "deterministic" },
    }),
  );
  assert.equal(unauthorizedP0.route, "escalate");
  assert.equal(unauthorizedP0.reason, "no authorized recovery action");
});

test("escalate policy skips deterministic recovery even when allowed is true", () => {
  const decision = routeIncident(
    baseTarget({
      recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
      policy: { severity: "high", priority: "P1", handler: "escalate" },
    }),
  );
  assert.deepEqual(decision, {
    route: "escalate",
    severity: "high",
    priority: "P1",
    reason: "policy requires immediate escalation",
  });
});

test("local-agent policy routes to local-agent even when restart authorization is false", () => {
  const decision = routeIncident(
    baseTarget({
      recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
      policy: { severity: "medium", priority: "P2", handler: "local-agent" },
    }),
  );
  assert.deepEqual(decision, {
    route: "local-agent",
    severity: "medium",
    priority: "P2",
    reason: "policy routed to local-agent diagnostic/recovery handler",
  });
});
