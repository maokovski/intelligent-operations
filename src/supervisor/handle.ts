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
} from "../types.ts";
import { verifyRecovery } from "../verification/verify.ts";

export type { ProbeFn };

export type HandleOptions = {
  stateDir?: string;
  probeImpl?: ProbeFn;
  persist?: boolean;
  executor?: ActionExecutor;
  recoveryHandler?: RecoveryHandler;
  signal?: AbortSignal;
};

/**
 * Minimal incident loop: probe, deterministic recovery if authorized, then
 * independent verification. Model-free by design; escalation and uncertain
 * outcomes are recorded explicitly rather than thrown.
 */
export async function handleTarget(target: TargetConfig, options: HandleOptions = {}): Promise<IncidentRecord> {
  const probeOnce = options.probeImpl ?? probe;
  const startedAt = new Date().toISOString();
  const record: IncidentRecord = {
    id: randomUUID(),
    target: target.name,
    startedAt,
    endedAt: "",
    outcome: "healthy",
    evidence: { initialProbe: await probeOnce(target, { signal: options.signal }) },
  };

  const finish = async (): Promise<IncidentRecord> => {
    record.endedAt = new Date().toISOString();
    if (options.persist !== false) {
      await appendIncident(record, options.stateDir ?? defaultStateDir());
    }
    return record;
  };

  if (record.evidence.initialProbe.ok) {
    return finish();
  }

  if (target.recovery?.allowed !== true) {
    record.outcome = "escalated";
    record.evidence.reason = "no authorized recovery action";
    return finish();
  }

  const executor = options.executor ?? defaultActionExecutor;
  const recoveryHandler = options.recoveryHandler ?? deterministicRecoveryHandler;
  record.evidence.handler = recoveryHandler.name;

  let result;
  try {
    result = await recoveryHandler.recover({
      target,
      initialProbe: record.evidence.initialProbe,
      executor,
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof ActionNotPermittedError) {
      record.outcome = "escalated";
      record.evidence.reason = error.message;
      return finish();
    }
    throw error;
  }

  if (result.action === undefined) {
    record.outcome = "escalated";
    record.evidence.reason = result.skippedReason ?? "recovery skipped without action";
    return finish();
  }

  record.evidence.action = result.action;
  record.evidence.verification = await verifyRecovery(target, probeOnce, { signal: options.signal });
  if (record.evidence.verification.ok) {
    record.outcome = result.action.skipped === true ? "healthy" : "recovered";
  } else if (result.action.uncertain) {
    record.outcome = "unknown";
    record.evidence.reason = "action outcome uncertain and verification failed";
  } else if (result.action.skipped === true) {
    record.outcome = "stopped";
    record.evidence.reason = result.action.error ?? "action cancelled before start";
  } else {
    record.outcome = "escalated";
    record.evidence.reason = "verification failed after action";
  }
  return finish();
}
