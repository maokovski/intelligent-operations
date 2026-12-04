import { validateBusinessWriteProbes } from "../config.ts";
import { handleTarget } from "../supervisor/handle.ts";
import type { IncidentRecord, TargetConfig, WriteConfirmation, WriteResult } from "../types.ts";
import { envProxyEnabled } from "./probes.ts";
import type { BoundWrite } from "./runtime.ts";

/** The supervisor owns the target incident. The business owns its goal and evidence. */
export function bindSupervisedWrite(
  target: TargetConfig, requires: string, targets: readonly TargetConfig[],
  confirm: (signal: AbortSignal) => Promise<WriteConfirmation>, stateDir?: string,
): BoundWrite {
  const usesHttp = validateBusinessWriteProbes(target, targets).some(({ kind }) => kind === undefined || kind === "http");
  return {
    id: `write:${target.name}`,
    target: target.name,
    kind: "write",
    question: "Can the configured target undergo one supervised change?",
    requires,
    async run(signal): Promise<WriteResult> {
      if (signal.aborted) return { action: "not-started" };
      if (usesHttp && envProxyEnabled()) {
        return { action: "not-started", reason: "out-of-scope" };
      }
      let incident: IncidentRecord | undefined;
      let handlingFailed = false;
      try {
        incident = await handleTarget(target, {
          allTargets: targets, signal, stateDir, confirmRecovery: () => confirm(signal),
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
