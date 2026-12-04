import { isCompositeCheckId, isLeafProbeKind } from "../config-values.ts";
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

const reasonLabels = new Map([
  ["target recovery already in progress", "Target locked by a recovery already in progress"],
  ["policy configured to observe only", "Observe-only policy"],
  ["policy requires immediate escalation", "Policy requires escalation"],
  ["no authorized recovery action", "No authorized recovery action"],
  ["probe cancelled before classification", "Probe cancelled before classification"],
  ["action cancelled before start", "Recovery action cancelled before start"],
  ["recovery skipped without action", "Recovery skipped without starting an action"],
  ["recovery has not passed its configured verification", "Independent verification has not passed"],
  ["verification failed after action", "Independent verification failed after the action"],
  ["recovery could not be confirmed because verification was indeterminate", "Independent verification was indeterminate"],
  ["action outcome uncertain and verification failed", "Action outcome unknown and independent verification failed"],
]);

function reasonSummary(record: IncidentRecord): string | undefined {
  const evidence = record.evidence;
  const reason = evidence?.reason;
  const known = typeof reason === "string" ? reasonLabels.get(reason) : undefined;
  if (known) return known;
  if (typeof reason === "string" && reason.startsWith("could not acquire target lock (")) return "Target lock unavailable";
  if (evidence?.recoveryConfirmation === "not-needed") return "Recovery prerequisites no longer require an action";
  if (evidence?.recoveryConfirmation === "indeterminate") return "Recovery prerequisites could not be confirmed";
  if (evidence?.action?.notStarted === true) return "Recovery action could not start";
  if (evidence?.action?.skipped === true) return "Recovery action was skipped";
  const decision = evidence?.classification?.decision;
  if (typeof decision === "string" && Object.hasOwn(classificationLabels, decision)) {
    return classificationLabels[decision as keyof typeof classificationLabels];
  }
  const routeReason = evidence?.route?.reason;
  const routed = typeof routeReason === "string" ? reasonLabels.get(routeReason) : undefined;
  if (routed) return routed;
  if (evidence?.route?.route === "observe") return "Observe-only route";
  if (reason !== undefined || record.outcome === "stopped" || record.outcome === "escalated" || record.outcome === "unknown") {
    return "Unknown";
  }
}

function probeDetail(probe: ProbeEvent): string | undefined {
  const code = typeof probe.error === "string" ? probe.error.split(": ").at(-1) : undefined;
  if (isProbeErrorCode(code)) return code;
  const timeout = typeof probe.error === "string" &&
    /^(?:Error: )?(?:dns|tcp|launchd|interface|command) probe timed out after \d+ms$/.test(probe.error);
  if (timeout) return probe.kind === "dns" ? "DNS timeout" : "Probe timeout";
}

export function probeSummary(probe: ProbeEvent): string {
  const verdict = probe.indeterminate === true ? "indeterminate" : probe.ok === true ? "healthy" : "unhealthy";
  const status = Number.isInteger(probe.status) ? ` (status ${probe.status})` : "";
  const detail = probeDetail(probe);
  return `${verdict}${status}${detail ? ` · ${detail}` : ""}`;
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
  const reason = reasonSummary(record);
  if (reason) lines.push(`  Reason: ${reason}`);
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

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validTime(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function repeatSignature(record: IncidentRecord): string | undefined {
  if (record.outcome !== "stopped" && record.outcome !== "escalated" && record.outcome !== "unknown") return;
  const evidence = record.evidence;
  const probe = evidence?.initialProbe;
  const classification = evidence?.classification;
  if (!nonempty(record.target) || !probe || probe.ok !== false || (probe.kind !== "composite" && !isLeafProbeKind(probe.kind))
      || !classification || !nonempty(classification.reason) || typeof classification.decision !== "string"
      || (classification.decision !== "confirmed" && !Object.hasOwn(classificationLabels, classification.decision))
      || (classification.openIncidentId !== undefined && !nonempty(classification.openIncidentId))
      || (probe.indeterminate !== undefined && probe.indeterminate !== true)
      || (probe.error !== undefined && typeof probe.error !== "string")
      || (probe.summary !== undefined && typeof probe.summary !== "string")
      || (probe.status !== undefined && !Number.isInteger(probe.status))
      || !validTime(record.startedAt) || !validTime(probe.at)
      || evidence?.action || evidence?.verification || evidence?.resolvedIncidentId
      || evidence?.recoveryConfirmation || evidence?.dependencyCheck || evidence?.actionReviewRequiredAt) return;
  const composite = probe.composite;
  const checks = composite?.checks;
  if (probe.kind === "composite" && ((composite?.mode !== "all" && composite?.mode !== "any")
      || !validTime(composite.at) || (composite.verdict !== "unhealthy" && composite.verdict !== "indeterminate")
      || !Array.isArray(checks) || checks.length < 2 || !checks.every((check) => check &&
        isCompositeCheckId(check.id) && isLeafProbeKind(check.kind)
        && (check.verdict === "healthy" || check.verdict === "unhealthy" || check.verdict === "indeterminate")
        && validTime(check.at)))) return;
  // Without an incident reference, require a concrete error on an inconclusive probe.
  // Equal missing identifiers never establish that two records belong to one incident.
  if (classification.openIncidentId === undefined && (classification.decision !== "indeterminate"
      || probe.indeterminate !== true || probeDetail(probe) === undefined)) return;
  // Keep the recorded reasons in the comparison only. Human output uses approved fields.
  if (!nonempty(probe.error) && !Number.isInteger(probe.status) && !Array.isArray(checks)) return;
  const checkSignature = Array.isArray(checks) ? checks.map((check) => [check?.id, check?.kind, check?.verdict, check?.status]) : undefined;
  return JSON.stringify([
    record.target, record.outcome, classification.openIncidentId, classification.decision,
    classification.reason, evidence?.reason, evidence?.route?.route, evidence?.route?.reason,
    probe.kind, probe.indeterminate, probe.status, probe.error, probe.summary, composite?.mode, checkSignature,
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
      const reason = reasonSummary(record);
      if (reason) lines.push(`  Reason: ${reason}`);
    }
    index = next;
  }
  return lines;
}
