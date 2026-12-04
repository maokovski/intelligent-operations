import { isDeepStrictEqual } from "node:util";
import {
  ActionNotPermittedError,
  defaultActionExecutor,
  requireAuthorizedRestart,
} from "../executor/executor.ts";
import { deterministicRecoveryHandler } from "../recovery/deterministic.ts";
import type {
  ActionEvent, ActionExecutor, ClassificationEvidence, HandlerPolicy, IncidentRecord, ProbeEvent,
  ProbeFn, RecoveryHandler, RecoveryResult, RouteDecision, TargetConfig, TargetState,
} from "../types.ts";
import { verifyRecovery } from "../verification/verify.ts";
import { finishUnstartedAttempt, saveInFlightAttempt, type FinishIncident } from "./checkpoints.ts";
import type { ClassificationResult } from "./classifier.ts";
import type { HandleOptions } from "./handle.ts";
import { routeIncident } from "./router.ts";

function resolveHandler(route: HandlerPolicy, options: HandleOptions): RecoveryHandler | undefined {
  if (route === "deterministic") {
    return options.handlers?.deterministic ?? options.recoveryHandler ?? deterministicRecoveryHandler;
  }
  if (route === "local-agent") {
    return options.handlers?.["local-agent"];
  }
  return undefined;
}

export function routeAuthorizedRecovery(
  target: TargetConfig,
  state: TargetState,
  classification: ClassificationEvidence,
  options: HandleOptions,
): { authorizedTarget: TargetConfig; route: RouteDecision } {
  // Keep the authorized settings separate from objects passed to pluggable handlers.
  const authorizedTarget = structuredClone(target);
  const router = options.router ?? routeIncident;
  const routingTarget = options.router === undefined ? authorizedTarget : structuredClone(authorizedTarget);
  const route = router(routingTarget, { state, classification });
  return { authorizedTarget, route };
}

type TrackedExecution =
  | { status: "completed"; result: RecoveryResult | undefined; lastExecutedAction: ActionEvent | undefined }
  | { status: "error"; error: unknown; lastExecutedAction: ActionEvent | undefined };

async function executeTrackedRecovery(
  recoveryHandler: RecoveryHandler,
  baseExecutor: ActionExecutor,
  authorizedTarget: TargetConfig,
  openIncidentId: string,
  initialProbe: ProbeEvent,
  state: TargetState,
  compactClass: ClassificationEvidence,
  route: RouteDecision,
  options: HandleOptions,
): Promise<TrackedExecution> {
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

  let result: RecoveryResult | undefined;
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
    return { status: "error", error, lastExecutedAction };
  }
  return { status: "completed", result, lastExecutedAction };
}

export async function handleRoutedRecovery(
  {
    target, authorizedTarget, route, classification, compactClass, state, record, initialProbe, probeForVerification,
    openIncidentId, cooldownMs, finish, persist, stateDir, options,
  }: {
    target: TargetConfig;
    authorizedTarget: TargetConfig;
    route: RouteDecision;
    classification: ClassificationResult;
    compactClass: ClassificationEvidence;
    state: TargetState;
    record: IncidentRecord;
    initialProbe: ProbeEvent;
    probeForVerification: ProbeFn;
    openIncidentId: string;
    cooldownMs: number;
    finish: FinishIncident;
    persist: boolean;
    stateDir: string;
    options: HandleOptions;
  },
): Promise<IncidentRecord> {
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

  if (options.confirmRecovery !== undefined) {
    // The target lock is held. Check the caller's prerequisites before reserving an attempt.
    const confirmation = await options.confirmRecovery().catch(() => "indeterminate" as const);
    record.evidence.recoveryConfirmation = options.signal?.aborted ? "indeterminate" : confirmation;
    if (record.evidence.recoveryConfirmation !== "required") {
      record.outcome = "stopped";
      record.evidence.reason = confirmation === "not-needed" && !options.signal?.aborted
        ? "recovery is no longer needed by the caller"
        : "recovery prerequisites could not be confirmed";
      return await finish({ ...classification.nextState, lifecycle: "suspected", openIncidentId, lastOutcome: "stopped" });
    }
  }

  const baseExecutor = options.executor ?? defaultActionExecutor;
  record.evidence.handler = recoveryHandler.name;

  // Record possible execution before invoking recovery. A healthy probe may
  // later close the incident while the action still requires review.
  const preAttemptIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const preAttemptTimestamps = [...classification.nextState.attemptTimestamps, preAttemptIso];
  if (persist) {
    await saveInFlightAttempt(classification.nextState, openIncidentId, preAttemptIso, preAttemptTimestamps, stateDir);
  }

  const execution = await executeTrackedRecovery(
    recoveryHandler, baseExecutor, authorizedTarget, openIncidentId, initialProbe, state, compactClass, route, options,
  );
  const { lastExecutedAction } = execution;
  if (execution.status === "error") {
    const { error } = execution;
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
    const actionRequiresReview = lastExecutedAction === undefined || lastExecutedAction.uncertain;
    if (actionRequiresReview) record.evidence.actionReviewRequiredAt = preAttemptIso;
    try {
      await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastUnknownAt: preAttemptIso,
        ...(actionRequiresReview ? { actionReviewRequiredAt: preAttemptIso } : {}),
        attemptTimestamps: preAttemptTimestamps,
        lastOutcome: "unknown",
        updatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      });
    } catch {
      // Original recovery error takes precedence after state & incident persistence.
    }
    throw error;
  }

  const { result } = execution;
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
  const actionReview = resolvedAction.uncertain ? { actionReviewRequiredAt: preAttemptIso } : {};
  if (resolvedAction.uncertain) record.evidence.actionReviewRequiredAt = preAttemptIso;
  if (lastExecutedAction?.notStarted === true && !lastExecutedAction.uncertain) {
    // Use the executor's launch result to decide whether this rollback is safe.
    const reason = lastExecutedAction.error ?? "recovery process did not start";
    return await finishUnstartedAttempt(reason, state, classification, record, openIncidentId, finish);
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
    record.evidence.verification = await verifyRecovery(target, probeForVerification, { signal: options.signal });
  } catch (error) {
    record.outcome = "unknown";
    record.evidence.reason = error instanceof Error ? error.message : String(error);
    try {
      await finish({
        ...classification.nextState,
        lifecycle: "escalated",
        openIncidentId,
        lastUnknownAt: preAttemptIso,
        ...actionReview,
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
    if (resolvedAction.uncertain) record.evidence.reason = "action outcome uncertain; automatic retry requires explicit review";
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
      ...actionReview,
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
      ...actionReview,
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
}
