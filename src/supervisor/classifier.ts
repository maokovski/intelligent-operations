import type {
  ClassificationDecision,
  ClassificationEvidence,
  ProbeEvent,
  TargetConfig,
  TargetState,
} from "../types.ts";

export type ClassifyInput = {
  target: TargetConfig;
  state: TargetState;
  probe: ProbeEvent;
  nowMs?: number;
  probeStartedMs?: number;
};

export type ClassificationResult = ClassificationEvidence & {
  nextState: TargetState;
};

function pruneAttempts(timestamps: string[], nowMs: number, windowMs: number): string[] {
  const cutoff = nowMs - windowMs;
  return timestamps.filter((ts) => {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) && parsed >= cutoff;
  });
}

export function activeDeadline(until: string | undefined, nowMs: number): string | undefined {
  return until !== undefined && Date.parse(until) > nowMs ? until : undefined;
}

/**
 * Pure event classifier: honors manual pause before applying the ordinary
 * debounce, incident deduplication, cooldown, budget, and unknown-outcome guard.
 */
export function classifyEvent(input: ClassifyInput): ClassificationResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const windowMs = input.target.guardrails?.windowMs ?? 300_000;
  const confirmFailures = input.target.guardrails?.confirmFailures ?? 1;
  const maxAttempts = input.target.guardrails?.maxAttempts;
  const prunedAttempts = pruneAttempts(input.state.attemptTimestamps, nowMs, windowMs);
  // A probe started during maintenance stays observe-only even if the pause expires mid-probe.
  const pausedUntil = activeDeadline(input.state.pausedUntil, input.probeStartedMs ?? nowMs);

  if (pausedUntil !== undefined) {
    return {
      decision: "paused",
      reason: "target is paused for manual maintenance until " + pausedUntil,
      consecutiveFailures: input.state.consecutiveFailures,
      attemptsInWindow: prunedAttempts.length,
      ...(input.state.openIncidentId !== undefined ? { openIncidentId: input.state.openIncidentId } : {}),
      pausedUntil,
      nextState: { ...input.state, lastProbeAt: input.probe.at, updatedAt: nowIso },
    };
  }

  const cooldownUntil = activeDeadline(input.state.cooldownUntil, nowMs);

  if (input.probe.indeterminate === true) {
    // Missing evidence preserves the failure streak and any guard from a prior action.
    return {
      decision: "indeterminate",
      reason: input.probe.error ?? "probe could not determine health",
      consecutiveFailures: input.state.consecutiveFailures,
      attemptsInWindow: prunedAttempts.length,
      ...(input.state.openIncidentId !== undefined ? { openIncidentId: input.state.openIncidentId } : {}),
      nextState: { ...input.state, lastProbeAt: input.probe.at, updatedAt: nowIso },
    };
  }

  if (input.probe.ok) {
    const nextState: TargetState = {
      target: input.target.name,
      lifecycle: cooldownUntil !== undefined ? "cooldown" : "idle",
      consecutiveFailures: 0,
      attemptTimestamps: prunedAttempts,
      lastProbeAt: input.probe.at,
      ...(input.state.actionReviewRequiredAt !== undefined
        ? { actionReviewRequiredAt: input.state.actionReviewRequiredAt } : {}),
      ...(input.state.lastOutcome !== undefined ? { lastOutcome: input.state.lastOutcome } : {}),
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      updatedAt: nowIso,
    };
    return {
      decision: "healthy",
      reason: "probe succeeded",
      consecutiveFailures: 0,
      attemptsInWindow: prunedAttempts.length,
      nextState,
    };
  }

  const consecutiveFailures = input.state.consecutiveFailures + 1;
  let decision: ClassificationDecision;
  let reason: string;
  let lifecycle: TargetState["lifecycle"];

  if (input.state.actionReviewRequiredAt !== undefined) {
    decision = "unknown_guard";
    lifecycle = "escalated";
    reason = "previous action outcome requires explicit review before retrying";
  } else if (input.state.lastUnknownAt !== undefined) {
    decision = "unknown_guard";
    lifecycle = "escalated";
    reason = "previous recovery action had uncertain outcome; manual check or healthy probe required before retrying";
  } else if (cooldownUntil !== undefined) {
    decision = "cooldown";
    lifecycle = "cooldown";
    reason = `target is in cooldown until ${cooldownUntil}`;
  } else if (consecutiveFailures < confirmFailures) {
    decision = "suspected";
    lifecycle = "suspected";
    reason = `failure ${consecutiveFailures}/${confirmFailures} awaiting confirmation`;
  } else if (maxAttempts !== undefined && prunedAttempts.length >= maxAttempts) {
    decision = "budget_exhausted";
    lifecycle = "escalated";
    reason = `retry budget exhausted (${prunedAttempts.length}/${maxAttempts} in ${windowMs}ms)`;
  } else {
    decision = "confirmed";
    lifecycle = "routing";
    reason = "failure confirmed within guardrails";
  }

  const nextState: TargetState = {
    target: input.target.name,
    lifecycle,
    consecutiveFailures,
    attemptTimestamps: prunedAttempts,
    lastProbeAt: input.probe.at,
    updatedAt: nowIso,
    ...(input.state.openIncidentId !== undefined ? { openIncidentId: input.state.openIncidentId } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(input.state.lastUnknownAt !== undefined ? { lastUnknownAt: input.state.lastUnknownAt } : {}),
    ...(input.state.actionReviewRequiredAt !== undefined
      ? { actionReviewRequiredAt: input.state.actionReviewRequiredAt } : {}),
    ...(input.state.lastOutcome !== undefined ? { lastOutcome: input.state.lastOutcome } : {}),
    ...(input.state.lastAlertedIncidentId !== undefined
      ? { lastAlertedIncidentId: input.state.lastAlertedIncidentId }
      : {}),
    ...(input.state.lastAlertedOutcome !== undefined
      ? { lastAlertedOutcome: input.state.lastAlertedOutcome }
      : {}),
  };

  return {
    decision,
    reason,
    consecutiveFailures,
    attemptsInWindow: prunedAttempts.length,
    ...(input.state.openIncidentId !== undefined ? { openIncidentId: input.state.openIncidentId } : {}),
    nextState,
  };
}
