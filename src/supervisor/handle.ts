import { randomUUID } from "node:crypto";
import { appendIncident, defaultStateDir } from "../incidents/store.ts";
import { probe } from "../monitor/probe.ts";
import { ActionNotPermittedError, restartTarget } from "../recovery/restart.ts";
import type { IncidentRecord, ProbeEvent, TargetConfig } from "../types.ts";
import { verifyRecovery } from "../verification/verify.ts";

export type ProbeFn = (target: TargetConfig) => Promise<ProbeEvent>;

export type HandleOptions = {
  stateDir?: string;
  probeImpl?: ProbeFn;
  persist?: boolean;
};

/**
 * Minimal incident loop: probe, deterministic recovery if authorized, then
 * independent verification. Model-free by design; escalation is a recorded
 * outcome, not an exception.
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
    evidence: { initialProbe: await probeOnce(target) },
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

  try {
    record.evidence.action = await restartTarget(target);
  } catch (error) {
    if (error instanceof ActionNotPermittedError) {
      record.outcome = "escalated";
      record.evidence.reason = error.message;
      return finish();
    }
    throw error;
  }

  record.evidence.verification = await verifyRecovery(target, probeOnce);
  if (record.evidence.verification.ok) {
    record.outcome = "recovered";
  } else {
    record.outcome = "escalated";
    record.evidence.reason = "verification failed after action";
  }
  return finish();
}
