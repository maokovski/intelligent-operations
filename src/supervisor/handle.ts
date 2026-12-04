import { randomUUID } from "node:crypto";
import { defaultStateDir } from "../incidents/store.ts";
import { summarizeHealthObservation } from "../monitor/health-observation.ts";
import { probe } from "../monitor/probe.ts";
import type {
  ActionExecutor, AlertNotifier, HandlerPolicy, HealthObservation, IncidentRecord, ProbeFn, RecoveryHandler, RouterFn, TargetConfig,
  WriteConfirmation,
} from "../types.ts";
import { verifyRecovery } from "../verification/verify.ts";
import { handleRoutedRecovery, routeAuthorizedRecovery } from "./authorized-execution.ts";
import { createFinish, recordLockMiss, stopForProbeCancellation } from "./checkpoints.ts";
import { classifyEvent } from "./classifier.ts";
import { describeDependencySuppression, probeParentsOnFailure, resolveParentTargets } from "./dependencies.ts";
import { acquireTargetLock, initialTargetState, loadTargetState } from "./state.ts";

export type { ProbeFn };

export type HandleOptions = {
  stateDir?: string;
  allTargets?: readonly TargetConfig[];
  probeImpl?: ProbeFn;
  observationSource?: HealthObservation["source"];
  persist?: boolean;
  recordHealthyHeartbeat?: boolean;
  recordLockContention?: boolean;
  onIncident?: (record: IncidentRecord) => void;
  executor?: ActionExecutor;
  recoveryHandler?: RecoveryHandler;
  handlers?: Partial<Record<HandlerPolicy, RecoveryHandler>>;
  router?: RouterFn;
  confirmRecovery?: () => Promise<WriteConfirmation>;
  notifier?: AlertNotifier;
  signal?: AbortSignal;
  now?: () => number;
};

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function compactClassification(classification: ReturnType<typeof classifyEvent>) {
  return {
    decision: classification.decision,
    reason: classification.reason,
    consecutiveFailures: classification.consecutiveFailures,
    attemptsInWindow: classification.attemptsInWindow,
    ...(classification.openIncidentId !== undefined
      ? { openIncidentId: classification.openIncidentId }
      : {}),
    ...(classification.pausedUntil !== undefined ? { pausedUntil: classification.pausedUntil } : {}),
  };
}

/**
 * Incident handling loop: acquires per-target lock first, probes the target,
 * evaluates guardrails, routes confirmed incidents via extensible router &
 * handler registry, verifies health independently, and queues deduplicated
 * offline alerts without dropping incident records if notification fails.
 */
export async function handleTarget(target: TargetConfig, options: HandleOptions = {}): Promise<IncidentRecord> {
  const probeOnce = options.probeImpl ?? probe;
  const persist = options.persist !== false;
  const stateDir = options.stateDir ?? defaultStateDir();
  const lockStartMs = options.now?.() ?? Date.now();
  const parentTargets = resolveParentTargets(target, options.allTargets);
  const lock = persist ? await acquireTargetLock(target.name, stateDir) : null;
  if (persist && lock === null) {
    return await recordLockMiss(target, stateDir, lockStartMs, options);
  }

  try {
    const abortedBeforeProbe = isAborted(options.signal);
    const probeStartedMs = options.now?.() ?? Date.now();
    const initialProbe = await probeOnce(target, { signal: options.signal });
    const observationSource = options.observationSource ?? "handle";
    const latestHealth = isAborted(options.signal) ? undefined
      : summarizeHealthObservation(target.probe, initialProbe, observationSource);
    const nowMs = options.now?.() ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const record: IncidentRecord = {
      id: randomUUID(),
      target: target.name,
      startedAt: nowIso,
      endedAt: "",
      outcome: "healthy",
      evidence: { initialProbe },
    };

    // If cancellation arrived mid-probe, do not feed the aborted probe error into
    // failure counters, state mutations, or alerts.
    if (!abortedBeforeProbe && isAborted(options.signal) && !initialProbe.ok) {
      return await stopForProbeCancellation(record, persist, stateDir, options);
    }

    const state = persist
      ? await loadTargetState(target.name, stateDir, nowIso)
      : initialTargetState(target.name, nowIso);
    const observations = {
      lastHealthObservation: latestHealth ?? state.lastHealthObservation,
      lastVerificationObservation: state.lastVerificationObservation,
    };
    const probeForVerification: ProbeFn = async (probeTarget, probeOptions) => {
      const result = await probeOnce(probeTarget, probeOptions);
      if (!isAborted(probeOptions?.signal)) {
        observations.lastVerificationObservation = summarizeHealthObservation(probeTarget.probe, result, observationSource);
      }
      return result;
    };
    const finish = createFinish(target, state, record, initialProbe, persist, stateDir, options, observations);

    const classification = classifyEvent({ target, state, probe: initialProbe, nowMs, probeStartedMs });
    // The in-flight action checkpoint also persists the latest completed routine sample.
    Object.assign(classification.nextState, observations);
    if (classification.decision === "paused" || classification.decision === "indeterminate") {
      record.outcome = "stopped";
      record.evidence.reason = classification.reason;
      record.evidence.classification = compactClassification(classification);
      return await finish(classification.nextState);
    }

    if (!initialProbe.ok && parentTargets.length > 0) {
      const dependency = await probeParentsOnFailure(parentTargets, probeOnce, abortedBeforeProbe, options);
      if (dependency.status === "cancelled") {
        return await stopForProbeCancellation(record, persist, stateDir, options);
      }
      if (dependency.status === "blocked") {
        return await finish(describeDependencySuppression(
          target, state, record, initialProbe, dependency.parent, dependency.probe, options.now?.() ?? Date.now(),
        ));
      }
    }

    const compactClass = compactClassification(classification);
    record.evidence.classification = compactClass;

    if (classification.decision === "healthy") {
      const hasUnresolvedRecovery = state.openIncidentId !== undefined || state.lastUnknownAt !== undefined;
      if (hasUnresolvedRecovery && target.verification?.probe !== undefined) {
        // A weaker routine check must not clear an incident or uncertain action by itself.
        const verification = await verifyRecovery(target, probeForVerification, { signal: options.signal, singleAttempt: true });
        record.evidence.verification = verification;
        if (!verification.ok) {
          record.outcome = "stopped";
          record.evidence.reason = "recovery has not passed its configured verification";
          return await finish({
            ...state,
            consecutiveFailures: classification.nextState.consecutiveFailures,
            attemptTimestamps: classification.nextState.attemptTimestamps,
            lastProbeAt: initialProbe.at,
            updatedAt: nowIso,
          });
        }
      }
      if (state.openIncidentId !== undefined) {
        record.outcome = "resolved_externally";
        record.evidence.resolvedIncidentId = state.openIncidentId;
        return await finish({ ...classification.nextState, lastOutcome: "healthy" });
      }
      record.outcome = "healthy";
      const recordHealthy = options.recordHealthyHeartbeat !== false ||
        state.lastOutcome !== "healthy" ||
        state.lastUnknownAt !== undefined ||
        state.consecutiveFailures > 0;
      return await finish({ ...classification.nextState, lastOutcome: "healthy" }, recordHealthy);
    }

    if (classification.decision === "suspected" || classification.decision === "cooldown") {
      record.outcome = "stopped";
      record.evidence.reason = classification.reason;
      return await finish({ ...classification.nextState, lastOutcome: "stopped" });
    }

    const openIncidentId = state.openIncidentId ?? record.id;

    if (classification.decision === "unknown_guard") {
      record.outcome = "unknown";
      record.evidence.reason = classification.reason;
      if (state.actionReviewRequiredAt !== undefined) {
        record.evidence.actionReviewRequiredAt = state.actionReviewRequiredAt;
      }
      return await finish({
        ...classification.nextState,
        openIncidentId,
        lastOutcome: "unknown",
      });
    }

    const cooldownMs = target.guardrails?.cooldownMs ?? 0;

    if (classification.decision === "budget_exhausted") {
      record.outcome = "escalated";
      record.evidence.reason = classification.reason;
      return await finish({
        ...classification.nextState,
        openIncidentId,
        lastOutcome: "escalated",
      });
    }

    const { authorizedTarget, route } = routeAuthorizedRecovery(target, state, compactClass, options);
    record.evidence.route = route;
    return await handleRoutedRecovery({
      target, authorizedTarget, route, classification, compactClass, state, record, initialProbe, probeForVerification,
      openIncidentId, cooldownMs, finish, persist, stateDir, options,
    });
  } finally {
    await lock?.release();
  }
}
