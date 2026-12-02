import type { RouteDecision, TargetConfig } from "../types.ts";

/**
 * Pure policy router: keeps severity, priority, handler selection, and action
 * authorization decoupled. High priority never overrides observe-only policy
 * or grants write authorization. "local-agent" may route even without restart
 * authorization. The supervisor still needs a registered handler and the
 * executor separately enforces write boundaries.
 */
export function routeIncident(target: TargetConfig): RouteDecision {
  const severity = target.policy?.severity ?? "medium";
  const priority = target.policy?.priority ?? "P2";
  const handler = target.policy?.handler ?? "deterministic";

  if (handler === "observe") {
    return {
      route: "observe",
      severity,
      priority,
      reason: "policy configured to observe only",
    };
  }

  if (handler === "escalate") {
    return {
      route: "escalate",
      severity,
      priority,
      reason: "policy requires immediate escalation",
    };
  }

  if (handler === "local-agent") {
    return {
      route: "local-agent",
      severity,
      priority,
      reason: "policy routed to local-agent diagnostic/recovery handler",
    };
  }

  if (target.recovery?.allowed !== true) {
    return {
      route: "escalate",
      severity,
      priority,
      reason: "no authorized recovery action",
    };
  }

  return {
    route: "deterministic",
    severity,
    priority,
    reason: "authorized deterministic recovery",
  };
}
