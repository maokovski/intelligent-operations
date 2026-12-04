import { observationStatus } from "../monitor/health-observation.ts";
import { describeProbe } from "../monitor/probe.ts";
import { activeDeadline } from "../supervisor/classifier.ts";
import { readTargetLockStatus, readTargetState } from "../supervisor/state.ts";
import type { HealthObservation, ProbeSettings, TargetConfig } from "../types.ts";

export async function readTargetStatus(target: TargetConfig, stateDir: string) {
  const [result, lockStatus] = await Promise.all([
    readTargetState(target.name, stateDir),
    readTargetLockStatus(target.name, stateDir),
  ]);
  const nowMs = Date.now();
  const state = result.status === "available" ? result.state : undefined;
  const missing = result.status === "missing";
  const probeKind = target.probe.kind ?? "http";
  const intervalMs = target.probe.intervalMs ?? 30_000;
  const recovery = {
    lifecycle: state?.lifecycle ?? (missing ? "idle" : null),
    consecutiveFailures: state?.consecutiveFailures ?? (missing ? 0 : null),
    openIncidentId: state?.openIncidentId ?? null,
    lastUnknownAt: state?.lastUnknownAt ?? null,
    lastOutcome: state?.lastOutcome ?? null,
  };
  const control = {
    authorized: target.recovery?.allowed === true,
    lockStatus,
    cooldownUntil: state?.cooldownUntil ?? null,
    paused: state === undefined ? (missing ? false : null) : activeDeadline(state.pausedUntil, nowMs) !== undefined,
    pausedUntil: state?.pausedUntil ?? null,
    actionReviewRequiredAt: state?.actionReviewRequiredAt ?? null,
  };
  const readObservation = (observation: HealthObservation | undefined, settings: ProbeSettings) => ({
    status: result.status === "corrupt" || result.status === "unreadable" ? "unknown" as const
      : observationStatus(observation, settings, intervalMs, nowMs),
    observation: observation ?? null,
  });
  return {
    target: target.name,
    probeKind,
    probe: describeProbe(target.probe),
    ...(target.probe.kind === undefined || target.probe.kind === "http" ? { url: target.probe.url } : {}),
    dependsOn: target.dependsOn ?? [],
    intervalMs,
    policy: {
      severity: target.policy?.severity ?? "medium",
      priority: target.policy?.priority ?? "P2",
      handler: target.policy?.handler ?? "deterministic",
    },
    stateStatus: result.status,
    ...recovery,
    ...control,
    lastProbeAt: state?.lastProbeAt ?? null,
    ...(probeKind === "composite" ? { lastCompositeProbe: state?.lastCompositeProbe ?? null } : {}),
    health: {
      routine: readObservation(state?.lastHealthObservation, target.probe),
      verification: readObservation(state?.lastVerificationObservation, target.verification?.probe ?? target.probe),
    },
    recovery,
    control,
  };
}

export type TargetStatus = Awaited<ReturnType<typeof readTargetStatus>>;
