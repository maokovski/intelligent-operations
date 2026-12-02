import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ActionNotPermittedError,
  defaultActionExecutor,
  requireAuthorizedRestart,
} from "../executor/executor.ts";
import { appendIncident, defaultStateDir } from "../incidents/store.ts";
import { probe } from "../monitor/probe.ts";
import { deterministicRecoveryHandler } from "../recovery/deterministic.ts";
import type {
  ActionEvent,
  ActionExecutor,
  AlertNotifier,
  EscalateOutcome,
  HandlerPolicy,
  IncidentRecord,
  ProbeFn,
  RecoveryHandler,
  RouterFn,
  TargetConfig,
  TargetState,
} from "../types.ts";
import { createAlertRecord, createFileAlertNotifier } from "../verification/notifier.ts";
import { verifyRecovery } from "../verification/verify.ts";
import { classifyEvent } from "./classifier.ts";
import { routeIncident } from "./router.ts";
import {
  acquireTargetLock,
  initialTargetState,
  loadTargetState,
  readTargetLockStatus,
  saveTargetState,
} from "./state.ts";

export type { ProbeFn };

export type HandleOptions = {
  stateDir?: string;
  allTargets?: readonly TargetConfig[];
  probeImpl?: ProbeFn;
  persist?: boolean;
  recordHealthyHeartbeat?: boolean;
  recordLockContention?: boolean;
  onIncident?: (record: IncidentRecord) => void;
  executor?: ActionExecutor;
  recoveryHandler?: RecoveryHandler;
  handlers?: Partial<Record<HandlerPolicy, RecoveryHandler>>;
  router?: RouterFn;
  notifier?: AlertNotifier;
  signal?: AbortSignal;
  now?: () => number;
};

const DEFAULT_ESCALATE_ON: readonly EscalateOutcome[] = ["escalated", "unknown"];

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function resolveParentTargets(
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

function isEscalateOutcome(outcome: IncidentRecord["outcome"]): outcome is EscalateOutcome {
  return outcome === "escalated" || outcome === "unknown";
}

function shouldEnqueueAlert(
  target: TargetConfig,
  outcome: IncidentRecord["outcome"],
  state: TargetState,
  incidentId: string,
): outcome is EscalateOutcome {
  if (!isEscalateOutcome(outcome)) {
    return false;
  }
  const escalateOn = target.policy?.escalateOn ?? DEFAULT_ESCALATE_ON;
  if (!escalateOn.includes(outcome)) {
    return false;
  }
  if (state.lastAlertedIncidentId === incidentId && state.lastAlertedOutcome === outcome) {
    return false;
  }
  return true;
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

function resolveHandler(route: HandlerPolicy, options: HandleOptions): RecoveryHandler | undefined {
  if (route === "deterministic") {
    return options.handlers?.deterministic ?? options.recoveryHandler ?? deterministicRecoveryHandler;
  }
  if (route === "local-agent") {
    return options.handlers?.["local-agent"];
  }
  return undefined;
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
  const writeIncident = async (record: IncidentRecord): Promise<void> => {
    await appendIncident(record, stateDir);
    options.onIncident?.(record);
  };
  const lockStartMs = options.now?.() ?? Date.now();
  const parentTargets = resolveParentTargets(target, options.allTargets);
  const lock = persist ? await acquireTargetLock(target.name, stateDir) : null;
  if (persist && lock === null) {
    const lockStatus = await readTargetLockStatus(target.name, stateDir);
    const stoppedAt = new Date(lockStartMs).toISOString();
    const record: IncidentRecord = {
      id: randomUUID(),
      target: target.name,
      startedAt: stoppedAt,
      endedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      outcome: "stopped",
      evidence: {
        reason: lockStatus === "held"
          ? "target recovery already in progress"
          : `could not acquire target lock (current lock status: ${lockStatus})`,
      },
    };
    // Periodic lock misses are visible in status and opt-in cycle output.
    if (options.recordLockContention !== false) await writeIncident(record);
    return record;
  }

  try {
    const abortedBeforeProbe = isAborted(options.signal);
    const probeStartedMs = options.now?.() ?? Date.now();
    const initialProbe = await probeOnce(target, { signal: options.signal });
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
      record.outcome = "stopped";
      record.endedAt = new Date(options.now?.() ?? Date.now()).toISOString();
      record.evidence.reason = "probe cancelled before classification";
      if (persist) {
        await writeIncident(record);
      }
      return record;
    }

    const state = persist
      ? await loadTargetState(target.name, stateDir, nowIso)
      : initialTargetState(target.name, nowIso);

    const finish = async (
      nextState: TargetState,
      recordIncident = true,
      closureGuardAt = state.lastUnknownAt,
    ): Promise<IncidentRecord> => {
      record.endedAt = new Date(options.now?.() ?? Date.now()).toISOString();
      const alertIncidentId = nextState.openIncidentId ?? state.openIncidentId ?? record.id;
      const notifier = options.notifier ?? (persist ? createFileAlertNotifier(stateDir) : undefined);
      let stateToSave: TargetState =
        record.outcome === "healthy" || record.outcome === "recovered" || record.outcome === "resolved_externally"
          ? nextState
          : {
              ...nextState,
              ...(state.lastAlertedIncidentId !== undefined
                ? { lastAlertedIncidentId: state.lastAlertedIncidentId }
                : {}),
              ...(state.lastAlertedOutcome !== undefined
                ? { lastAlertedOutcome: state.lastAlertedOutcome }
                : {}),
            };
      if (persist) {
        if (initialProbe.composite !== undefined) {
          stateToSave = { ...stateToSave, lastCompositeProbe: initialProbe.composite };
        } else if (stateToSave.lastCompositeProbe !== undefined) {
          const { lastCompositeProbe: _previous, ...withoutComposite } = stateToSave;
          stateToSave = withoutComposite;
        }
      }
      let alertError: unknown;

      if (
        notifier !== undefined &&
        shouldEnqueueAlert(target, record.outcome, state, alertIncidentId)
      ) {
        const alert = createAlertRecord(record, {
          severity: record.evidence.route?.severity ?? target.policy?.severity ?? "medium",
          priority: record.evidence.route?.priority ?? target.policy?.priority ?? "P2",
          incidentId: alertIncidentId,
        });
        if (persist && state.openIncidentId === undefined) {
          // A crash during the first enqueue must leave an incident the next healthy probe can close.
          stateToSave = { ...stateToSave, openIncidentId: alertIncidentId };
          await saveTargetState(stateToSave, stateDir);
        }
        try {
          // Mark the alert as queued only after the outbox accepts it, so enqueue failure can be retried.
          await notifier.enqueue(alert);
          record.evidence.alertId = alert.id;
          stateToSave = {
            ...stateToSave,
            lastAlertedIncidentId: alertIncidentId,
            lastAlertedOutcome: record.outcome,
          };
        } catch (error) {
          alertError = error;
        }
      }

      if (persist) {
        const resolvedIncidentId = record.evidence.resolvedIncidentId;
        if (resolvedIncidentId !== undefined) {
          // Preserve recovery limits and permit a relapse alert even if reconciliation is interrupted.
          await saveTargetState({
            ...stateToSave,
            openIncidentId: resolvedIncidentId,
            ...(closureGuardAt !== undefined ? { lastUnknownAt: closureGuardAt } : {}),
          }, stateDir);
          await appendIncident(record, stateDir);
          await notifier?.resolve?.(target.name, resolvedIncidentId);
        }
        await saveTargetState(stateToSave, stateDir);
        if (resolvedIncidentId !== undefined) {
          options.onIncident?.(record);
        } else if (recordIncident || record.evidence.alertId !== undefined || alertError !== undefined) {
          await writeIncident(record);
        }
      }

      if (alertError !== undefined) {
        throw alertError;
      }
      return record;
    };

    const classification = classifyEvent({ target, state, probe: initialProbe, nowMs, probeStartedMs });
    if (classification.decision === "paused") {
      record.outcome = "stopped";
      record.evidence.reason = classification.reason;
      record.evidence.classification = compactClassification(classification);
      return await finish(classification.nextState);
    }

    if (classification.decision === "indeterminate") {
      record.outcome = "stopped";
      record.evidence.reason = classification.reason;
      record.evidence.classification = compactClassification(classification);
      return await finish(classification.nextState);
    }

    if (!initialProbe.ok) {
      // Probe dependencies afresh before handling the child. An earlier healthy result may be stale.
      for (const parentTarget of parentTargets) {
        const parentProbe = await probeOnce(parentTarget, { signal: options.signal });
        if (!abortedBeforeProbe && isAborted(options.signal)) {
          record.outcome = "stopped";
          record.endedAt = new Date(options.now?.() ?? Date.now()).toISOString();
          record.evidence.reason = "probe cancelled before classification";
          if (persist) {
            await writeIncident(record);
          }
          return record;
        }
        if (!parentProbe.ok) {
          const suppressedNowMs = options.now?.() ?? Date.now();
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
          return await finish({
            ...unpausedState,
            lastProbeAt: initialProbe.at,
            lastOutcome: "stopped",
            updatedAt: suppressedNowIso,
          });
        }
      }
    }

    const compactClass = compactClassification(classification);
    record.evidence.classification = compactClass;

    if (classification.decision === "healthy") {
      const hasUnresolvedRecovery = state.openIncidentId !== undefined || state.lastUnknownAt !== undefined;
      if (hasUnresolvedRecovery && target.verification?.probe !== undefined) {
        // A weaker routine check must not clear an incident or uncertain action by itself.
        const verification = await verifyRecovery(target, probeOnce, { signal: options.signal, singleAttempt: true });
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

    // Keep the authorized settings separate from objects passed to pluggable handlers.
    const authorizedTarget = structuredClone(target);
    const router = options.router ?? routeIncident;
    const routingTarget = options.router === undefined ? authorizedTarget : structuredClone(authorizedTarget);
    const route = router(routingTarget, { state, classification: compactClass });
    record.evidence.route = route;

    if (route.route === "observe") {
      record.outcome = "stopped";
      record.evidence.reason = route.reason;
      return await finish({
        ...classification.nextState,
        lifecycle: "suspected",
        openIncidentId,
        lastOutcome: "stopped",
      });
    }

    if (route.route === "escalate") {
      record.outcome = "escalated";
      record.evidence.reason = route.reason;
      return await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
      });
    }

    const recoveryHandler = resolveHandler(route.route, options);
    if (recoveryHandler === undefined) {
      record.outcome = "escalated";
      record.evidence.reason = `no recovery handler registered for route: ${route.route}`;
      return await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
      });
    }

    const baseExecutor = options.executor ?? defaultActionExecutor;
    let handlerActive = true;
    let execution: Promise<ActionEvent> | undefined;
    let lastExecutedAction: ActionEvent | undefined;
    let duplicateDenial: ActionNotPermittedError | undefined;
    const trackedExecutor: ActionExecutor = {
      execute(execTarget, execOptions) {
        let request: Promise<ActionEvent>;
        try {
          if (!handlerActive) {
            throw new ActionNotPermittedError(`recovery handler is no longer active for target ${authorizedTarget.name}`);
          }
          if (execution !== undefined) {
            duplicateDenial ??= new ActionNotPermittedError(
              `recovery handler already requested restart for target ${authorizedTarget.name}`,
            );
            throw duplicateDenial;
          }
          if (
            execTarget?.name !== authorizedTarget.name ||
            !isDeepStrictEqual(execTarget.recovery, authorizedTarget.recovery)
          ) {
            throw new ActionNotPermittedError(
              `restart must match the preauthorized action for target ${authorizedTarget.name}`,
            );
          }
          requireAuthorizedRestart(authorizedTarget);
          execution = Promise.resolve().then(async () => {
            const action = await baseExecutor.execute(authorizedTarget, execOptions);
            lastExecutedAction = { ...action };
            return action;
          });
          request = execution;
        } catch (error) {
          request = Promise.reject(error);
        }
        // The handler can ignore the request without creating an unhandled rejection.
        void request.catch(() => {});
        return request;
      },
    };
    record.evidence.handler = recoveryHandler.name;

    // Persist an in-flight unknown marker before invoking recovery so a crash or
    // forced kill cannot trigger a blind retry on the next cycle.
    const preAttemptIso = new Date(options.now?.() ?? Date.now()).toISOString();
    const preAttemptTimestamps = [...classification.nextState.attemptTimestamps, preAttemptIso];
    if (persist) {
      await saveTargetState(
        {
          ...classification.nextState,
          lifecycle: "executing",
          openIncidentId,
          lastUnknownAt: preAttemptIso,
          attemptTimestamps: preAttemptTimestamps,
          updatedAt: preAttemptIso,
        },
        stateDir,
      );
    }

    let result;
    try {
      try {
        result = await recoveryHandler.recover({
          incidentId: openIncidentId,
          target: structuredClone(authorizedTarget),
          initialProbe,
          state,
          classification: compactClass,
          route,
          executor: trackedExecutor,
          signal: options.signal,
        });
      } catch (error) {
        if (duplicateDenial === undefined || error !== duplicateDenial) throw error;
      } finally {
        handlerActive = false;
        // Finish work the handler already started before moving on or releasing the lock.
        await execution;
      }
    } catch (error) {
      if (error instanceof ActionNotPermittedError && lastExecutedAction === undefined) {
        record.outcome = "escalated";
        record.evidence.reason = error.message;
        return await finish({
          ...classification.nextState,
          lifecycle: "escalated",
          openIncidentId,
          lastOutcome: "escalated",
        });
      }
      record.outcome = "unknown";
      record.evidence.reason = error instanceof Error ? error.message : String(error);
      try {
        await finish({
          ...classification.nextState,
          lifecycle: "escalated",
          openIncidentId,
          lastUnknownAt: preAttemptIso,
          attemptTimestamps: preAttemptTimestamps,
          lastOutcome: "unknown",
          updatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
        });
      } catch {
        // Original recovery error takes precedence after state & incident persistence.
      }
      throw error;
    }

    // Prefer the executor's recorded result when the handler also reports an action.
    const resolvedAction = lastExecutedAction ?? result?.action;
    if (resolvedAction === undefined) {
      record.outcome = "escalated";
      record.evidence.reason = result?.skippedReason ?? "recovery skipped without action";
      return await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
      });
    }

    record.evidence.action = resolvedAction;
    if (lastExecutedAction?.notStarted === true && !lastExecutedAction.uncertain) {
      // Use the executor's launch result to decide whether this rollback is safe.
      const reason = lastExecutedAction.error ?? "recovery process did not start";
      record.outcome = "escalated";
      record.evidence.reason = reason;
      return await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastOutcome: "escalated",
        lastStartFailure: reason,
      }, state.lastStartFailure !== reason || state.openIncidentId !== openIncidentId);
    }

    if (resolvedAction.skipped === true && target.verification?.probe !== undefined) {
      // A different check cannot establish recovery after a failed routine probe and no action.
      record.outcome = "stopped";
      record.evidence.reason = resolvedAction.error ?? "action cancelled before start";
      return await finish({
        ...classification.nextState,
        lifecycle: "suspected",
        openIncidentId,
        lastOutcome: "stopped",
        updatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      });
    }

    try {
      record.evidence.verification = await verifyRecovery(target, probeOnce, { signal: options.signal });
    } catch (error) {
      record.outcome = "unknown";
      record.evidence.reason = error instanceof Error ? error.message : String(error);
      try {
        await finish({
          ...classification.nextState,
          lifecycle: "escalated",
          openIncidentId,
          lastUnknownAt: preAttemptIso,
          attemptTimestamps: preAttemptTimestamps,
          lastOutcome: "unknown",
          updatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
        });
      } catch {
        // Original verification error takes precedence after state & incident persistence.
      }
      throw error;
    }

    const actionAttempted = resolvedAction.skipped !== true;
    const actionMs = options.now?.() ?? Date.now();
    const actionIso = new Date(actionMs).toISOString();
    const attemptTimestamps = actionAttempted
      ? preAttemptTimestamps
      : classification.nextState.attemptTimestamps;
    const cooldownUntil =
      actionAttempted && cooldownMs > 0
        ? new Date(actionMs + cooldownMs).toISOString()
        : classification.nextState.cooldownUntil;

    if (record.evidence.verification.ok) {
      const lastOutcome = actionAttempted ? "recovered" : "healthy";
      record.outcome = lastOutcome;
      if (state.openIncidentId !== undefined) {
        record.evidence.resolvedIncidentId = state.openIncidentId;
        if (!actionAttempted) record.outcome = "resolved_externally";
      }
      return await finish({
        target: target.name,
        lifecycle: cooldownUntil !== undefined ? "cooldown" : "idle",
        consecutiveFailures: 0,
        attemptTimestamps,
        lastProbeAt: record.evidence.verification.at,
        lastOutcome,
        updatedAt: actionIso,
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      }, true, actionAttempted ? preAttemptIso : state.lastUnknownAt);
    }

    // If every observation was inconclusive, block a blind retry of an action that may have run.
    const verificationIndeterminate = record.evidence.verification.observed.length > 0 &&
      record.evidence.verification.observed.every((event) => event.indeterminate === true);
    if (resolvedAction.uncertain || (actionAttempted && verificationIndeterminate)) {
      record.outcome = "unknown";
      record.evidence.reason = verificationIndeterminate
        ? "recovery could not be confirmed because verification was indeterminate"
        : "action outcome uncertain and verification failed";
      return await finish({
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
    }

    if (!actionAttempted) {
      record.outcome = "stopped";
      record.evidence.reason = resolvedAction.error ?? "action cancelled before start";
      return await finish({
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
        ...(state.lastAlertedIncidentId !== undefined
          ? { lastAlertedIncidentId: state.lastAlertedIncidentId }
          : {}),
        ...(state.lastAlertedOutcome !== undefined
          ? { lastAlertedOutcome: state.lastAlertedOutcome }
          : {}),
      });
    }

    record.outcome = "escalated";
    record.evidence.reason = "verification failed after action";
    return await finish({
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
  } finally {
    await lock?.release();
  }
}
