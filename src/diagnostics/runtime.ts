import { addAbortListener } from "node:events";
import { MAX_COMPOSITE_CHECKS, validateProbeTimeout } from "../config.ts";
import type { BusinessConfig } from "../types.ts";
import type { LocalEvidence, LocalEvidenceKind, ProbeAssessment, ProbeVerdict } from "../types.ts";
import { combineVerdicts } from "../verdict.ts";

type Fact = LocalEvidence<LocalEvidenceKind>;
type Description = { id: string; target: string; question: string; evidenceKind: LocalEvidenceKind };
type ReadDescription = Description & { kind: "read"; timeoutMs: number };
type TestDescription = Description & { kind: "test"; requires: string };
type CapabilityDescription = ReadDescription | TestDescription;

export type BoundCapability<F extends Fact> =
  | (ReadDescription & { run: (signal: AbortSignal, timeoutMs: number) => Promise<F> })
  | (TestDescription & { run: (fact: F) => ProbeAssessment });

type Goal = { target: string } & (
  { testId: string } | { mode: BusinessConfig["mode"]; testIds: readonly string[] }
);
type Step = {
  id: string;
  reason: string;
  target: string;
  question: string;
  outcome: "completed" | "interrupted" | "failed";
  evidenceId?: string;
  observer?: "local";
  at?: string;
  latencyMs?: number;
  verdict?: ProbeVerdict;
  status?: number;
};

type StopReason = "goal-satisfied" | "policy-stopped" | "no-capability" | "no-progress"
  | "step-limit" | "timeout" | "cancelled";
export type DiagnosisReport = {
  target: string; verdict: ProbeVerdict; stopReason: StopReason; steps: Step[]; policyReason?: string;
};
export type DiagnosisOptions = { signal?: AbortSignal; maxSteps?: number; timeoutMs?: number };
export type Decision = { id: string; reason: string } | { stop: true; reason?: string };
type DecisionInput = {
  goal: Readonly<Goal>;
  evidence: readonly Readonly<Step>[];
  capabilities: readonly Readonly<CapabilityDescription>[];
};
export type Decide = (input: DecisionInput, signal: AbortSignal) => Decision | Promise<Decision>;

async function awaitDecision(decide: Decide, input: DecisionInput, signal: AbortSignal): Promise<Decision> {
  let listener: Disposable | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return decide(input, signal);
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export function diagnosisLimits(options: DiagnosisOptions, ceiling = 5) {
  const { maxSteps = ceiling, timeoutMs = 15_000 } = options;
  if (!Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > ceiling) throw new RangeError("invalid step budget");
  validateProbeTimeout(timeoutMs, "diagnosis timeout");
  return { maxSteps, timeoutMs };
}

export async function runDiagnosis<F extends Fact>(
  goal: Goal, capabilities: readonly BoundCapability<F>[], decide: Decide, options: DiagnosisOptions = {},
): Promise<DiagnosisReport> {
  const { signal: parentSignal } = options;
  const mode = "mode" in goal ? goal.mode : undefined;
  const testIds = "testId" in goal ? [goal.testId] : [...goal.testIds];
  const { maxSteps, timeoutMs } = diagnosisLimits(options, mode === undefined ? 5 : testIds.length * 2);
  const catalog = new Map(capabilities.map((capability) => [capability.id, capability]));
  if (catalog.size !== capabilities.length || testIds.length < 1 || testIds.length > MAX_COMPOSITE_CHECKS
    || new Set(testIds).size !== testIds.length || testIds.some((id) => {
      const test = catalog.get(id);
      return test?.kind !== "test" || (mode === undefined && test.target !== goal.target);
    })) {
    throw new Error("invalid diagnosis bindings");
  }
  const descriptions: readonly CapabilityDescription[] = capabilities.map((capability) => {
    const { id, target, question, evidenceKind } = capability;
    const description = { id, target, question, evidenceKind };
    return capability.kind === "read"
      ? Object.freeze({ ...description, kind: capability.kind, timeoutMs: capability.timeoutMs })
      : Object.freeze({ ...description, kind: capability.kind, requires: capability.requires });
  });
  const steps: Step[] = [];
  const facts = new Map<string, F>();
  const assessments = new Map<string, ProbeVerdict>();
  let verdict: ProbeVerdict = "indeterminate";
  const report = (stopReason: StopReason): DiagnosisReport => ({ target: goal.target, verdict, stopReason, steps });

  const deadline = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const timeout = new Error("diagnosis timed out");
  const timer = setTimeout(() => deadline.abort(timeout), timeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
  function interruption(): "timeout" | "cancelled" | undefined {
    if (performance.now() >= expiresAt) deadline.abort(timeout);
    if (signal.aborted) return signal.reason === timeout ? "timeout" : "cancelled";
  }

  try {
    while (true) {
      const stopped = interruption();
      if (stopped !== undefined) return report(stopped);

      let decision: Decision;
      try {
        decision = await awaitDecision(decide, {
          goal: "testIds" in goal ? { ...goal, testIds: [...testIds] } : { ...goal },
          evidence: steps.map((step) => ({ ...step })),
          capabilities: [...descriptions],
        }, signal);
      } catch {
        return report(interruption() ?? "no-progress");
      }
      const afterDecision = interruption();
      if (afterDecision !== undefined) return report(afterDecision);
      if (typeof decision !== "object" || decision === null) return report("no-progress");
      if ("stop" in decision) {
        if (decision.stop !== true || (decision.reason !== undefined && typeof decision.reason !== "string")) {
          return report("no-progress");
        }
        const result = report(verdict === "healthy" ? "goal-satisfied" : "policy-stopped");
        if (decision.reason) result.policyReason = decision.reason;
        return result;
      }
      if (typeof decision.id !== "string" || typeof decision.reason !== "string") return report("no-progress");

      const capability = catalog.get(decision.id);
      if (capability === undefined) return report("no-capability");
      if (steps.length >= maxSteps) return report("step-limit");
      if (steps.some(({ id }) => id === capability.id)) return report("no-progress");
      const { id, target, question } = capability;
      const step = { id, target, question, reason: decision.reason };

      try {
        if (capability.kind === "read") {
          const fact = await capability.run(signal, capability.timeoutMs);
          const interrupted = interruption();
          if (interrupted !== undefined) {
            steps.push({ ...step, outcome: "interrupted" });
            return report(interrupted);
          }
          if (fact.kind !== capability.evidenceKind || fact.observer !== "local" || !fact.id
            || [...facts.values()].some(({ id }) => id === fact.id)) {
            throw new Error("invalid read evidence");
          }
          facts.set(id, fact);
          const { id: evidenceId, observer, at, latencyMs } = fact;
          steps.push({ ...step, outcome: "completed", evidenceId, observer, at, latencyMs });
        } else {
          const fact = facts.get(capability.requires);
          if (fact === undefined || catalog.get(capability.requires)?.target !== target
            || fact.kind !== capability.evidenceKind) return report("no-progress");
          const { evidenceId, verdict: assessment, status } = capability.run(fact);
          const interrupted = interruption();
          if (interrupted !== undefined) {
            steps.push({ ...step, outcome: "interrupted" });
            return report(interrupted);
          }
          if (evidenceId !== fact.id) throw new Error("invalid test evidence reference");
          steps.push({ ...step, outcome: "completed", evidenceId, verdict: assessment, status });
          assessments.set(id, assessment);
          verdict = "testId" in goal ? assessments.get(goal.testId) ?? "indeterminate"
            : combineVerdicts(goal.mode, testIds.map((testId) => assessments.get(testId)));
        }
      } catch {
        const interrupted = interruption();
        // Adapter errors may include operational data.
        steps.push({ ...step, outcome: interrupted ? "interrupted" : "failed" });
        return report(interrupted ?? "no-progress");
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
