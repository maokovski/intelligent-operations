import { businessWriteProbes } from "../config.ts";
import { handleTarget } from "../supervisor/handle.ts";
import type { BusinessConfig, IncidentRecord, TargetConfig, WriteResult } from "../types.ts";
import { runBusiness } from "./business.ts";
import { envProxyEnabled } from "./probes.ts";
import type { BoundWrite, DiagnosisOptions } from "./runtime.ts";

function supervisedWriteProxyEnabled(target: TargetConfig, targets: readonly TargetConfig[]): boolean {
  return envProxyEnabled() && businessWriteProbes(target, targets)
    .some(({ kind }) => kind === undefined || kind === "http");
}

/** The supervisor owns the target incident. The business owns its goal and evidence. */
function bindSupervisedWrite(
  target: TargetConfig, requires: string, targets: readonly TargetConfig[], stateDir?: string,
): BoundWrite {
  return {
    id: `write:${target.name}`,
    target: target.name,
    kind: "write",
    question: "Can the configured target undergo one supervised change?",
    requires,
    async run(signal): Promise<WriteResult> {
      if (signal.aborted) return { action: "not-started" };
      if (supervisedWriteProxyEnabled(target, targets)) {
        return { action: "not-started", reason: "local-scope-unavailable" };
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

/** Wires the configured single-target Write into an otherwise ordinary business. */
export function handleBusiness(
  business: BusinessConfig, targets: readonly TargetConfig[], options: DiagnosisOptions & { stateDir?: string } = {},
) {
  const binding = business.write;
  const target = targets.find(({ name }) => name === binding?.target);
  if (binding === undefined || target === undefined) throw new Error("business has no registered Write binding");
  return runBusiness(business, targets, options, bindSupervisedWrite(target, binding.when, targets, options.stateDir));
}
