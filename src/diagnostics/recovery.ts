import { validateConfig } from "../config.ts";
import { handleTarget } from "../supervisor/handle.ts";
import type { Config, IncidentOutcome, ProbeVerdict } from "../types.ts";

type DiagnosisReport = {
  readonly verdict: ProbeVerdict;
  readonly stopReason: string;
  readonly observations: ReadonlyArray<{
    readonly id: string;
    readonly verdict: ProbeVerdict;
    readonly source?: {
      readonly requestId: string;
      readonly observerId: string;
      readonly checkId: string;
      readonly targetId: string;
      readonly observedAt: number;
    };
  }>;
};

export type DiagnosisRecoveryRule = {
  readonly target: string;
  readonly when: Readonly<Record<string, {
    readonly verdict: Exclude<ProbeVerdict, "indeterminate">;
    readonly observerId: string;
    readonly targetId: string;
    readonly maxAgeMs?: number;
  }>>;
};

type RecoveryResult =
  | { status: "stopped"; reason: "diagnosis-incomplete" | "no-applicable-rule" | "target-not-authorized" | "cancelled" }
  | {
      status: "evaluated";
      target: string;
      incidentId: string;
      outcome: IncidentOutcome;
      action: "none" | "skipped" | "not-started" | "uncertain" | "completed";
      verification: "passed" | "failed" | "indeterminate" | "unavailable";
    };

const EVIDENCE_MAX_AGE_MS = 30_000;

/**
 * Select at most one locally configured recovery from diagnosis findings. The
 * caller supplies trusted rules and scope-bound, verified observations. Models
 * can suggest read checks. They do not provide these rules or the target config.
 * A stricter source policy supplies its age limit in the rule. The supervisor
 * then rechecks the target under its usual write guardrails.
 */
export async function evaluateDiagnosisRecovery(
  config: Config,
  rules: readonly DiagnosisRecoveryRule[],
  report: DiagnosisReport,
  { requestId, stateDir, signal }: { requestId: string; stateDir: string; signal?: AbortSignal },
): Promise<RecoveryResult> {
  if (signal?.aborted) return { status: "stopped", reason: "cancelled" };
  if (!requestId || report.verdict !== "unhealthy" || report.stopReason !== "no-next-check") {
    return { status: "stopped", reason: "diagnosis-incomplete" };
  }

  const now = Date.now();
  const observations = new Map(report.observations.map((sample) => [sample.id, sample]));
  if (observations.size !== report.observations.length) {
    return { status: "stopped", reason: "diagnosis-incomplete" };
  }
  const rule = rules.find(({ when }) => {
    const conditions = Object.entries(when);
    if (!conditions.some(([, { verdict }]) => verdict === "unhealthy")) return false;
    return conditions.every(([id, { verdict, observerId, targetId, maxAgeMs = EVIDENCE_MAX_AGE_MS }]) => {
      const sample = observations.get(id);
      if (sample === undefined || (verdict !== "healthy" && verdict !== "unhealthy") || sample.verdict !== verdict) {
        return false;
      }
      const source = sample.source;
      if (source === undefined || source.requestId !== requestId || source.checkId !== id ||
          source.observerId !== observerId || source.targetId !== targetId ||
          !Number.isSafeInteger(source.observedAt) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) return false;

      // The source timestamp is retained by Logic. Its local processing time
      // must never extend the life of a source observation.
      const age = now - source.observedAt;
      return age >= 0 && age <= Math.min(maxAgeMs, EVIDENCE_MAX_AGE_MS);
    });
  });
  if (rule === undefined) return { status: "stopped", reason: "no-applicable-rule" };

  const { targets } = validateConfig(config);
  const target = targets.find(({ name }) => name === rule.target);
  if (target?.recovery?.allowed !== true ||
      (target.policy?.handler !== undefined && target.policy.handler !== "deterministic")) {
    return { status: "stopped", reason: "target-not-authorized" };
  }
  if (signal?.aborted) return { status: "stopped", reason: "cancelled" };

  // Use the actual target, its dependency probes and the persistent guardrails.
  // A stale diagnosis cannot replace a fresh confirmation or the recovery probe.
  const record = await handleTarget(target, { allTargets: targets, stateDir, signal });
  const action = record.evidence.action;
  const verification = record.evidence.verification;
  return {
    status: "evaluated",
    target: target.name,
    incidentId: record.id,
    outcome: record.outcome,
    action: action === undefined ? "none"
      : action.notStarted && !action.uncertain ? "not-started"
      : action.skipped ? "skipped" : action.uncertain ? "uncertain" : "completed",
    verification: verification === undefined ? "unavailable" : verification.ok ? "passed"
      : verification.observed.length > 0 && verification.observed.every((item) => item.indeterminate === true)
        ? "indeterminate" : "failed",
  };
}
