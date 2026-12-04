import { randomUUID } from "node:crypto";
import { appendIncident } from "../incidents/store.ts";
import type { EscalateOutcome, IncidentRecord, ProbeEvent, TargetConfig, TargetState } from "../types.ts";
import { createAlertRecord, createFileAlertNotifier } from "../verification/notifier.ts";
import type { ClassificationResult } from "./classifier.ts";
import type { HandleOptions } from "./handle.ts";
import { readTargetLockStatus, saveTargetState } from "./state.ts";

const DEFAULT_ESCALATE_ON: readonly EscalateOutcome[] = ["escalated", "unknown"];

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

async function writeIncident(record: IncidentRecord, stateDir: string, options: HandleOptions): Promise<void> {
  await appendIncident(record, stateDir);
  options.onIncident?.(record);
}

export async function recordLockMiss(
  target: TargetConfig,
  stateDir: string,
  lockStartMs: number,
  options: HandleOptions,
): Promise<IncidentRecord> {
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
  if (options.recordLockContention !== false) await writeIncident(record, stateDir, options);
  return record;
}

export async function stopForProbeCancellation(
  record: IncidentRecord,
  persist: boolean,
  stateDir: string,
  options: HandleOptions,
): Promise<IncidentRecord> {
  record.outcome = "stopped";
  record.endedAt = new Date(options.now?.() ?? Date.now()).toISOString();
  record.evidence.reason = "probe cancelled before classification";
  if (persist) {
    await writeIncident(record, stateDir, options);
  }
  return record;
}

export function createFinish(
  target: TargetConfig,
  state: TargetState,
  record: IncidentRecord,
  initialProbe: ProbeEvent,
  persist: boolean,
  stateDir: string,
  options: HandleOptions,
  observations: Pick<TargetState, "lastHealthObservation" | "lastVerificationObservation">,
) {
  return async function finish(
    nextState: TargetState,
    recordIncident = true,
    closureGuardAt = state.lastUnknownAt,
  ): Promise<IncidentRecord> {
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
      stateToSave = { ...stateToSave, ...observations };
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
        await writeIncident(record, stateDir, options);
      }
    }

    if (alertError !== undefined) {
      throw alertError;
    }
    return record;
  };
}

export type FinishIncident = ReturnType<typeof createFinish>;

export function saveInFlightAttempt(
  nextState: TargetState,
  openIncidentId: string,
  preAttemptIso: string,
  preAttemptTimestamps: string[],
  stateDir: string,
): Promise<string> {
  return saveTargetState(
    {
      ...nextState,
      lifecycle: "executing",
      openIncidentId,
      lastUnknownAt: preAttemptIso,
      actionReviewRequiredAt: preAttemptIso,
      attemptTimestamps: preAttemptTimestamps,
      updatedAt: preAttemptIso,
    },
    stateDir,
  );
}

export function finishUnstartedAttempt(
  reason: string,
  state: TargetState,
  classification: ClassificationResult,
  record: IncidentRecord,
  openIncidentId: string,
  finish: FinishIncident,
): Promise<IncidentRecord> {
  record.outcome = "escalated";
  record.evidence.reason = reason;
  return finish({
    ...classification.nextState,
    lifecycle: "escalated",
    openIncidentId,
    lastOutcome: "escalated",
    lastStartFailure: reason,
  }, state.lastStartFailure !== reason || state.openIncidentId !== openIncidentId);
}
