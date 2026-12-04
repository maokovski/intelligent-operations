import { validateBusinessWriteProbes } from "../config.ts";
import { handleTarget } from "../supervisor/handle.ts";
import type { IncidentRecord, TargetConfig, WriteResult } from "../types.ts";
import { envProxyEnabled } from "./probes.ts";
import type { BoundWrite } from "./runtime.ts";

/** The supervisor owns the target incident. The business owns its goal and evidence. */
export function bindSupervisedWrite(
  target: TargetConfig, requires: string, targets: readonly TargetConfig[], stateDir?: string,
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
          allTargets: targets, signal, stateDir, onIncident: (record) => { incident = record; },
        });
      } catch (error) {
        if (incident === undefined) throw error;
        handlingFailed = true;
      }
      const { action, verification } = incident.evidence;
      return {
        action: action?.uncertain || (handlingFailed && action === undefined) ? "unknown"
          : action === undefined || action.skipped || action.notStarted ? "not-started"
          : action.ok ? "completed" : "failed",
        incidentId: incident.id,
        incidentOutcome: incident.outcome,
        ...(verification === undefined ? {} : {
          verification: verification.ok ? "healthy"
            : verification.observed.some((observation) => !observation.indeterminate) ? "unhealthy" : "indeterminate",
        }),
      };
    },
  };
}
