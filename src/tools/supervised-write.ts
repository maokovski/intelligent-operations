import { handleTarget } from "../supervisor/handle.ts";
import type { IncidentRecord, TargetConfig, WriteConfirmation, WriteResult } from "../types.ts";
import type { BoundWrite } from "../diagnostics/runtime.ts";
import type { WriteDefinition } from "./contracts.ts";
import { httpRead } from "./http.ts";
import { launchdRead } from "./launchd.ts";
import { tcpRead } from "./tcp.ts";

// This is the supervised action's observation scope, independent of Read registration.
const supervisedReads = [httpRead, tcpRead, launchdRead];

function validateTarget(target: TargetConfig, targets: readonly TargetConfig[], field = "business Write") {
  const inputs: TargetConfig[] = [target];
  if (target.verification?.probe !== undefined) inputs.push({ ...target, probe: target.verification.probe });
  for (const name of target.dependsOn ?? []) {
    const parent = targets.find((candidate) => candidate.name === name);
    if (parent === undefined) throw new Error("business Write dependency is not registered");
    inputs.push(parent);
  }
  return inputs.map((input) => {
    const read = supervisedReads.find(({ probeKind }) => probeKind === (input.probe.kind ?? "http"));
    if (read === undefined) throw new Error(field + " requires local HTTP, TCP or launchd probes");
    read.validateTarget(input, field);
    return read;
  });
}

/** The supervisor owns the target incident. The business owns its goal and evidence. */
function bindSupervisedWrite(
  target: TargetConfig, requires: string, targets: readonly TargetConfig[],
  confirm: (signal: AbortSignal) => Promise<WriteConfirmation>, stateDir?: string,
): BoundWrite {
  const reads = validateTarget(target, targets);
  return {
    id: `write:${target.name}`,
    target: target.name,
    kind: "write",
    question: supervisedRestart.description,
    requires,
    async run(signal): Promise<WriteResult> {
      if (signal.aborted) return { action: "not-started" };
      if (reads.some((read) => read.unavailable?.() !== undefined)) {
        return { action: "not-started", reason: "out-of-scope" };
      }
      let incident: IncidentRecord | undefined;
      let handlingFailed = false;
      try {
        incident = await handleTarget(target, {
          allTargets: targets, signal, stateDir, confirmRecovery: () => confirm(signal),
          observationSource: "business",
          onIncident: (record) => { incident = record; },
        });
      } catch (error) {
        if (incident === undefined) throw error;
        handlingFailed = true;
      }
      const { action, verification, recoveryConfirmation, classification } = incident.evidence;
      let reason: WriteResult["reason"];
      if (incident.evidence.actionReviewRequiredAt !== undefined) {
        reason = "action-review-required";
      } else if (action === undefined && !handlingFailed) {
        if (recoveryConfirmation === "not-needed" || classification?.decision === "healthy") {
          reason = "no-longer-needed";
        } else if (recoveryConfirmation === "indeterminate" || classification?.decision === "indeterminate") {
          reason = "prerequisites-indeterminate";
        } else if (!signal.aborted) {
          reason = "guard-blocked";
        }
      }
      const decisiveObservation = verification?.observed.findLast((observation) =>
        verification.ok ? observation.ok : !observation.indeterminate);
      return {
        action: action?.uncertain || (handlingFailed && action === undefined) ? "unknown"
          : action === undefined || action.skipped || action.notStarted ? "not-started"
          : action.ok ? "completed" : "failed",
        incidentId: incident.id,
        incidentOutcome: incident.outcome,
        ...(reason === undefined ? {} : { reason }),
        ...(action === undefined || action.notStarted || action.skipped ? {} : { actionAt: action.at }),
        ...(verification === undefined ? {} : {
          verification: {
            verdict: verification.ok ? "healthy"
              : decisiveObservation ? "unhealthy" : "indeterminate",
            source: "supervisor-target-probe",
            at: decisiveObservation?.at ?? verification.observed.at(-1)?.at ?? verification.at,
            reference: incident.id,
          },
        }),
      };
    },
  };
}

export const supervisedRestart = {
  id: "restart",
  description: "Can the configured target undergo one supervised change?",
  probeKinds: supervisedReads.map(({ probeKind }) => probeKind),
  validateTarget,
  bind: bindSupervisedWrite,
} as const satisfies WriteDefinition;
