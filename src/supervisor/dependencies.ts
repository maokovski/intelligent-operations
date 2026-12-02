import type { IncidentRecord, ProbeEvent, ProbeFn, TargetConfig, TargetState } from "../types.ts";

export function resolveParentTargets(
  target: TargetConfig,
  allTargets: readonly TargetConfig[] | undefined,
): TargetConfig[] {
  if (target.dependsOn === undefined || target.dependsOn.length === 0 || allTargets === undefined) {
    return [];
  }
  const targetsByName = new Map(allTargets.map((candidate) => [candidate.name, candidate]));
  return target.dependsOn.flatMap((name) => {
    const parent = targetsByName.get(name);
    return parent === undefined ? [] : [parent];
  });
}

function countAttemptsInWindow(timestamps: readonly string[], nowMs: number, windowMs: number): number {
  const cutoff = nowMs - windowMs;
  let count = 0;
  for (const ts of timestamps) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed) && parsed >= cutoff) {
      count += 1;
    }
  }
  return count;
}

type ParentProbeResult =
  | { status: "healthy" | "cancelled" }
  | { status: "blocked"; parent: TargetConfig; probe: ProbeEvent };

export async function probeParentsOnFailure(
  parentTargets: readonly TargetConfig[],
  probeOnce: ProbeFn,
  abortedBeforeProbe: boolean,
  options: { signal?: AbortSignal },
): Promise<ParentProbeResult> {
  // Probe dependencies afresh before handling the child. An earlier healthy result may be stale.
  for (const parent of parentTargets) {
    const probe = await probeOnce(parent, { signal: options.signal });
    if (!abortedBeforeProbe && options.signal?.aborted === true) return { status: "cancelled" };
    if (!probe.ok) return { status: "blocked", parent, probe };
  }
  return { status: "healthy" };
}

export function describeDependencySuppression(
  target: TargetConfig,
  state: TargetState,
  record: IncidentRecord,
  initialProbe: ProbeEvent,
  parentTarget: TargetConfig,
  parentProbe: ProbeEvent,
  suppressedNowMs: number,
): TargetState {
  const suppressedNowIso = new Date(suppressedNowMs).toISOString();
  const windowMs = target.guardrails?.windowMs ?? 300_000;
  const attemptsInWindow = countAttemptsInWindow(
    state.attemptTimestamps,
    suppressedNowMs,
    windowMs,
  );
  const reason = parentProbe.indeterminate === true
    ? `suppressed because dependency health is indeterminate: ${parentTarget.name}`
    : `suppressed by unhealthy dependency: ${parentTarget.name}`;
  record.outcome = "stopped";
  record.evidence.reason = reason;
  record.evidence.dependencyCheck = { parent: parentTarget.name, probe: parentProbe };
  record.evidence.classification = {
    decision: "suppressed",
    reason,
    consecutiveFailures: state.consecutiveFailures,
    attemptsInWindow,
    ...(state.openIncidentId !== undefined ? { openIncidentId: state.openIncidentId } : {}),
  };
  const { pausedUntil: _expiredPause, ...unpausedState } = state;
  return {
    ...unpausedState,
    lastProbeAt: initialProbe.at,
    lastOutcome: "stopped",
    updatedAt: suppressedNowIso,
  };
}
