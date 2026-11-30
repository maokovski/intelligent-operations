import { randomUUID } from "node:crypto";
import { ActionNotPermittedError, defaultActionExecutor } from "../executor/executor.ts";
import { appendIncident, defaultStateDir } from "../incidents/store.ts";
import { probe } from "../monitor/probe.ts";
import { deterministicRecoveryHandler } from "../recovery/deterministic.ts";
import type {
  ActionExecutor,
  IncidentRecord,
  ProbeFn,
  RecoveryHandler,
  TargetConfig,
  TargetState,
} from "../types.ts";
import { verifyRecovery } from "../verification/verify.ts";
import { classifyEvent } from "./classifier.ts";
import { acquireTargetLock, initialTargetState, loadTargetState, saveTargetState } from "./state.ts";

export type { ProbeFn };

export type HandleOptions = {
  stateDir?: string;
  probeImpl?: ProbeFn;
  persist?: boolean;
  executor?: ActionExecutor;
  recoveryHandler?: RecoveryHandler;
  signal?: AbortSignal;
  now?: () => number;
};

function compactClassification(classification: ReturnType<typeof classifyEvent>) {
  return {
    decision: classification.decision,
    reason: classification.reason,
    consecutiveFailures: classification.consecutiveFailures,
    attemptsInWindow: classification.attemptsInWindow,
    ...(classification.openIncidentId !== undefined
      ? { openIncidentId: classification.openIncidentId }
      : {}),
  };
}

/**
 * Incident handling loop: probes the target, acquires per-target lock, runs
 * debounce/dedup/cooldown/budget/unknown guardrails, executes authorized
 * recovery if confirmed, and verifies health independently.
 */
export async function handleTarget(target: TargetConfig, options: HandleOptions = {}): Promise<IncidentRecord> {
  const probeOnce = options.probeImpl ?? probe;
  const nowMs = options.now?.() ?? Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const persist = options.persist !== false;
  const stateDir = options.stateDir ?? defaultStateDir();
  const initialProbe = await probeOnce(target, { signal: options.signal });

  const record: IncidentRecord = {
    id: randomUUID(),
    target: target.name,
    startedAt,
    endedAt: "",
    outcome: "healthy",
    evidence: { initialProbe },
  };

  const finish = async (): Promise<IncidentRecord> => {
    record.endedAt = new Date(options.now?.() ?? Date.now()).toISOString();
    if (persist) {
      await appendIncident(record, stateDir);
    }
    return record;
  };

  const lock = persist ? await acquireTargetLock(target.name, stateDir, undefined, nowMs) : null;
  if (persist && lock === null) {
    record.outcome = "stopped";
    record.evidence.reason = "target recovery already in progress";
    return finish();
  }

  try {
    const state = persist
      ? await loadTargetState(target.name, stateDir, startedAt)
      : initialTargetState(target.name, startedAt);
    const classification = classifyEvent({ target, state, probe: initialProbe, nowMs });
    record.evidence.classification = compactClassification(classification);

    const saveNext = async (nextState: TargetState): Promise<void> => {
      if (persist) {
        await saveTargetState(nextState, stateDir);
      }
    };

    if (classification.decision === "healthy") {
      record.outcome = "healthy";
      await saveNext({ ...classification.nextState, lastOutcome: "healthy" });
      return finish();
    }

    if (classification.decision === "suspected" || classification.decision === "cooldown") {
      record.outcome = "stopped";
      record.evidence.reason = classification.reason;
      await saveNext({ ...classification.nextState, lastOutcome: "stopped" });
      return finish();
    }

    if (classification.decision === "unknown_guard") {
      record.outcome = "unknown";
      record.evidence.reason = classification.reason;
      await saveNext({ ...classification.nextState, lastOutcome: "unknown" });
      return finish();
    }

    const openIncidentId = state.openIncidentId ?? record.id;
    const cooldownMs = target.guardrails?.cooldownMs ?? 0;
    const escalationCooldown =
      cooldownMs > 0
        ? new Date(nowMs + cooldownMs).toISOString()
        : classification.nextState.cooldownUntil;

    if (classification.decision === "budget_exhausted") {
      record.outcome = "escalated";
      record.evidence.reason = classification.reason;
      await saveNext({
        ...classification.nextState,
        openIncidentId,
        lastOutcome: "escalated",
        ...(escalationCooldown !== undefined ? { cooldownUntil: escalationCooldown } : {}),
      });
      return finish();
    }

    if (target.recovery?.allowed !== true) {
      record.outcome = "escalated";
      record.evidence.reason = "no authorized recovery action";
      await saveNext({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
        ...(escalationCooldown !== undefined ? { cooldownUntil: escalationCooldown } : {}),
      });
      return finish();
    }

    const executor = options.executor ?? defaultActionExecutor;
    const recoveryHandler = options.recoveryHandler ?? deterministicRecoveryHandler;
    record.evidence.handler = recoveryHandler.name;

    let result;
    try {
      result = await recoveryHandler.recover({
        target,
        initialProbe,
        executor,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof ActionNotPermittedError) {
        record.outcome = "escalated";
        record.evidence.reason = error.message;
        await saveNext({
          ...classification.nextState,
          lifecycle: "escalated",
          openIncidentId,
          lastOutcome: "escalated",
          ...(escalationCooldown !== undefined ? { cooldownUntil: escalationCooldown } : {}),
        });
        return finish();
      }
      throw error;
    }

    if (result.action === undefined) {
      record.outcome = "escalated";
      record.evidence.reason = result.skippedReason ?? "recovery skipped without action";
      await saveNext({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
        ...(escalationCooldown !== undefined ? { cooldownUntil: escalationCooldown } : {}),
      });
      return finish();
    }

    record.evidence.action = result.action;
    record.evidence.verification = await verifyRecovery(target, probeOnce, { signal: options.signal });

    const actionAttempted = result.action.skipped !== true;
    const actionMs = options.now?.() ?? Date.now();
    const actionIso = new Date(actionMs).toISOString();
    const attemptTimestamps = actionAttempted
      ? [...classification.nextState.attemptTimestamps, actionIso]
      : classification.nextState.attemptTimestamps;
    const cooldownUntil =
      actionAttempted && cooldownMs > 0
        ? new Date(actionMs + cooldownMs).toISOString()
        : classification.nextState.cooldownUntil;

    if (record.evidence.verification.ok) {
      record.outcome = actionAttempted ? "recovered" : "healthy";
      await saveNext({
        target: target.name,
        lifecycle: cooldownUntil !== undefined ? "cooldown" : "idle",
        consecutiveFailures: 0,
        attemptTimestamps,
        lastProbeAt: record.evidence.verification.at,
        lastOutcome: record.outcome,
        updatedAt: actionIso,
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      });
    } else if (result.action.uncertain) {
      record.outcome = "unknown";
      record.evidence.reason = "action outcome uncertain and verification failed";
      await saveNext({
        target: target.name,
        lifecycle: "escalated",
        consecutiveFailures: classification.consecutiveFailures,
        openIncidentId,
        lastUnknownAt: actionIso,
        attemptTimestamps,
        lastProbeAt: record.evidence.verification.at,
        lastOutcome: "unknown",
        updatedAt: actionIso,
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      });
    } else if (!actionAttempted) {
      record.outcome = "stopped";
      record.evidence.reason = result.action.error ?? "action cancelled before start";
      await saveNext({
        target: target.name,
        lifecycle: "suspected",
        consecutiveFailures: classification.consecutiveFailures,
        openIncidentId,
        attemptTimestamps,
        lastProbeAt: record.evidence.verification.at,
        lastOutcome: "stopped",
        updatedAt: actionIso,
        ...(classification.nextState.cooldownUntil !== undefined
          ? { cooldownUntil: classification.nextState.cooldownUntil }
          : {}),
      });
    } else {
      record.outcome = "escalated";
      record.evidence.reason = "verification failed after action";
      await saveNext({
        target: target.name,
        lifecycle: cooldownUntil !== undefined ? "cooldown" : "escalated",
        consecutiveFailures: classification.consecutiveFailures,
        openIncidentId,
        attemptTimestamps,
        lastProbeAt: record.evidence.verification.at,
        lastOutcome: "escalated",
        updatedAt: actionIso,
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      });
    }

    return finish();
  } finally {
    await lock?.release();
  }
}
