import { isProbeErrorCode } from "../monitor/health-observation.ts";
import type { IncidentRecord, ProbeEvent } from "../types.ts";
import { localTime } from "./terminal.ts";

const outcomeLabels = {
  healthy: "Healthy",
  stopped: "Stopped",
  recovered: "Recovered",
  resolved_externally: "Resolved externally",
  escalated: "Escalated",
  unknown: "Outcome unknown",
};

const classificationLabels = {
  paused: "Maintenance pause",
  indeterminate: "Health could not be determined",
  suppressed: "Dependency check blocked recovery",
  suspected: "Waiting for failure confirmation",
  cooldown: "Recovery cooldown",
  budget_exhausted: "Recovery budget exhausted",
  unknown_guard: "Previous action outcome requires review",
};

export function probeSummary(probe: ProbeEvent): string {
  const verdict = probe.indeterminate === true ? "indeterminate" : probe.ok === true ? "healthy" : "unhealthy";
  const status = Number.isInteger(probe.status) ? ` (status ${probe.status})` : "";
  const code = typeof probe.error === "string" ? probe.error.split(": ").at(-1) : undefined;
  const timeout = typeof probe.error === "string" &&
    /^(?:Error: )?(?:dns|tcp|launchd|interface|command) probe timed out after \d+ms$/.test(probe.error);
  const detail = isProbeErrorCode(code) ? ` · ${code}`
    : timeout ? (probe.kind === "dns" ? " · DNS timeout" : " · Probe timeout") : "";
  return `${verdict}${status}${detail}`;
}

function incidentHeading(record: IncidentRecord): string {
  const outcome = Object.hasOwn(outcomeLabels, record.outcome) ? outcomeLabels[record.outcome] : "Unrecognized outcome";
  const decision = record.evidence?.classification?.decision;
  if (record.outcome === "stopped" && decision === "indeterminate") return "Indeterminate";
  return outcome;
}

export function incidentLines(record: IncidentRecord): string[] {
  const evidence = record.evidence;
  const lines = [`${localTime(record.startedAt)}  ${record.target}  ${incidentHeading(record)}`];
  if (evidence?.initialProbe && typeof evidence.initialProbe.ok === "boolean") {
    lines.push(`  Probe: ${probeSummary(evidence.initialProbe)}`);
  }
  const decision = evidence?.classification?.decision;
  if (decision && Object.hasOwn(classificationLabels, decision)) {
    lines.push(`  Reason: ${classificationLabels[decision as keyof typeof classificationLabels]}`);
  }
  if (evidence?.actionReviewRequiredAt) lines.push("  Action review required");
  const action = evidence?.action;
  if (action) {
    const result = action.uncertain === true ? "outcome unknown"
      : action.notStarted === true || action.skipped === true ? "not started"
        : action.ok === true ? "completed" : action.ok === false ? "failed" : "outcome unknown";
    lines.push(`  Action: ${result}`);
  }
  const verification = evidence?.verification;
  if (verification) {
    const observed = Array.isArray(verification.observed) ? verification.observed : [];
    const verdict = verification.ok === true && observed.some((sample) => sample?.ok === true) ? "healthy"
      : verification.ok === false && observed.some((sample) => sample?.ok === false && sample.indeterminate !== true)
        ? "unhealthy" : "indeterminate";
    lines.push(`  Independent verification: ${verdict} at ${localTime(verification.at)}`);
  }
  if (typeof evidence?.resolvedIncidentId === "string") lines.push(`  Resolved incident: ${evidence.resolvedIncidentId}`);
  return lines;
}

function repeatSignature(record: IncidentRecord): string | undefined {
  if (record.outcome !== "stopped" && record.outcome !== "escalated" && record.outcome !== "unknown") return;
  const evidence = record.evidence;
  const probe = evidence?.initialProbe;
  const classification = evidence?.classification;
  if (!probe || probe.ok !== false || typeof probe.kind !== "string" || typeof classification?.decision !== "string"
      || !Number.isFinite(Date.parse(record.startedAt))
      || evidence?.action || evidence?.verification || evidence?.resolvedIncidentId
      || evidence?.recoveryConfirmation || evidence?.dependencyCheck || evidence?.actionReviewRequiredAt) return;
  // Keep the recorded reasons in the comparison only. Human output uses approved fields.
  if (typeof probe.error !== "string" && !Number.isInteger(probe.status) && !Array.isArray(probe.composite?.checks)) return;
  const checks = Array.isArray(probe.composite?.checks)
    ? probe.composite.checks.map((check) => [check?.id, check?.kind, check?.verdict, check?.status]) : undefined;
  return JSON.stringify([
    record.target, record.outcome, classification.openIncidentId, classification.decision,
    classification.reason, evidence?.reason, evidence?.route?.route, evidence?.route?.reason,
    probe.kind, probe.indeterminate, probe.status, probe.error, probe.summary, probe.composite?.mode, checks,
  ]);
}

export function incidentSummary(
  records: readonly IncidentRecord[], gaps: ReadonlySet<number>, limit: number,
): string[] {
  const lines = [`Returned ${records.length} raw incident records (limit ${limit}). Times show the returned window.`];
  let index = 0;
  while (index < records.length) {
    const record = records[index]!;
    const signature = repeatSignature(record);
    let next = index + 1;
    let earliest = Date.parse(record.startedAt);
    let latest = earliest;
    while (signature !== undefined && next < records.length && !gaps.has(next)
      && repeatSignature(records[next]!) === signature) {
      const at = Date.parse(records[next++]!.startedAt);
      earliest = Math.min(earliest, at);
      latest = Math.max(latest, at);
    }
    if (next - index === 1) {
      lines.push(...incidentLines(record));
    } else {
      const linked = record.evidence?.classification?.openIncidentId;
      const incident = typeof linked === "string" ? ` · incident ${linked}` : "";
      lines.push(`${record.target}  ${incidentHeading(record)}${incident}`);
      lines.push(`  ${next - index} records · ${localTime(earliest)} – ${localTime(latest)}`);
      lines.push(`  Probe: ${probeSummary(record.evidence.initialProbe!)}`);
    }
    index = next;
  }
  return lines;
}
