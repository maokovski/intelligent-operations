import { addAbortListener } from "node:events";
import { MAX_COMPOSITE_CHECKS, validateProbeTimeout } from "../config-values.ts";
import type { BusinessConfig, WriteResult } from "../types.ts";
import type { LocalEvidence, LocalEvidenceKind, ProbeAssessment, ProbeVerdict } from "../types.ts";
import { combineVerdicts } from "../verdict.ts";

type Fact = LocalEvidence<LocalEvidenceKind>;
type Description = { id: string; target: string; question: string };
type EvidenceDescription = Description & { evidenceKind: LocalEvidenceKind };
type ReadDescription = EvidenceDescription & { kind: "read"; timeoutMs: number };
type TestDescription = EvidenceDescription & { kind: "test"; requires: string };
type WriteDescription = Description & { kind: "write"; requires: string };
type CapabilityDescription = ReadDescription | TestDescription | WriteDescription;
export type BoundWrite = WriteDescription & { run: (signal: AbortSignal) => Promise<WriteResult> };
export type BoundRead<F extends Fact> = ReadDescription & { run: (signal: AbortSignal, timeoutMs: number) => Promise<F> };
export type BoundTest<F extends Fact> = TestDescription & { run: (fact: F) => ProbeAssessment };

export type BoundCapability<F extends Fact> = BoundRead<F> | BoundTest<F> | BoundWrite;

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
  phase?: "before-write" | "after-write" | "recheck";
  write?: WriteResult;
};

type StopReason = "goal-satisfied" | "policy-stopped" | "no-capability" | "no-progress"
  | "step-limit" | "timeout" | "cancelled" | "write-blocked";
export type DiagnosisReport = {
  target: string; verdict: ProbeVerdict; stopReason: StopReason; steps: Step[]; policyReason?: string;
  recovery?: ProbeVerdict;
  phase?: Step["phase"];
};
export type DiagnosisOptions = { signal?: AbortSignal; maxSteps?: number; timeoutMs?: number };
export type Decision = { id: string; reason: string } | { stop: true; reason?: string };
type DecisionInput = {
  goal: Readonly<Goal>;
  evidence: readonly Readonly<Step>[];
  capabilities: readonly Readonly<CapabilityDescription>[];
  lastWrite?: Readonly<WriteResult>;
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

function readWriteResult(result: WriteResult): WriteResult {
  const { action, verification, reason, actionAt, incidentId, incidentOutcome } = result;
  if (action !== "not-started" && action !== "completed" && action !== "failed" && action !== "unknown") {
    throw new Error("invalid Write action status");
  }
  const receipt = { action, reason, actionAt, incidentId, incidentOutcome };
  if (verification === undefined) return receipt;
  const { verdict, at, source, reference } = verification;
  const verificationTime = typeof at === "string" ? Date.parse(at) : NaN;
  const actionTime = typeof actionAt === "string" ? Date.parse(actionAt) : NaN;
  if ((verdict !== "healthy" && verdict !== "unhealthy" && verdict !== "indeterminate")
    || typeof source !== "string" || source.trim() === "" || !Number.isFinite(verificationTime)
    || (action !== "not-started" && (!Number.isFinite(actionTime) || verificationTime < actionTime))) {
    throw new Error("invalid Write verification evidence");
  }
  return { ...receipt, verification: { verdict, at, source, reference } };
}

function copyWriteResult(write: WriteResult): WriteResult {
  return { ...write, ...(write.verification ? { verification: { ...write.verification } } : {}) };
}

export async function runDiagnosis<F extends Fact>(
  goal: Goal, capabilities: readonly BoundCapability<F>[], decide: Decide, options: DiagnosisOptions = {},
): Promise<DiagnosisReport> {
  const { signal: parentSignal } = options;
  const mode = "mode" in goal ? goal.mode : undefined;
  const testIds = "testId" in goal ? [goal.testId] : [...goal.testIds];
  const writes = capabilities.filter((capability) => capability.kind === "write");
  const phaseLimit = testIds.length * 2;
  const { maxSteps, timeoutMs } = diagnosisLimits(options,
    mode === undefined ? 5 : writes.length === 0 ? phaseLimit : 2 * phaseLimit + 1);
  const catalog = new Map(capabilities.map((capability) => [capability.id, capability]));
  if (catalog.size !== capabilities.length || testIds.length < 1 || testIds.length > MAX_COMPOSITE_CHECKS
    || new Set(testIds).size !== testIds.length || testIds.some((id) => {
      const test = catalog.get(id);
      return test?.kind !== "test" || (mode === undefined && test.target !== goal.target);
    }) || writes.length > 1 || writes.some(({ requires, target }) =>
      mode === undefined || !testIds.includes(requires) || catalog.get(requires)?.target !== target)) {
    throw new Error("invalid diagnosis bindings");
  }
  const descriptions: readonly CapabilityDescription[] = capabilities.map((capability) => {
    const { id, target, question } = capability;
    const description = { id, target, question };
    if (capability.kind === "write") {
      return Object.freeze({ ...description, kind: capability.kind, requires: capability.requires });
    }
    const { evidenceKind } = capability;
    return capability.kind === "read"
      ? Object.freeze({ ...description, evidenceKind, kind: capability.kind, timeoutMs: capability.timeoutMs })
      : Object.freeze({ ...description, evidenceKind, kind: capability.kind, requires: capability.requires });
  });
  const steps: Step[] = [];
  const facts = new Map<string, F>();
  const evidenceIds = new Set<string>();
  const assessments = new Map<string, ProbeVerdict>();
  let verdict: ProbeVerdict = "indeterminate";
  let phaseStart = 0;
  let phase: Step["phase"] = writes.length === 0 ? undefined : "before-write";
  let write: WriteResult | undefined;
  const recovery = (): ProbeVerdict => combineVerdicts("all", [write?.verification?.verdict, verdict]);
  const report = (stopReason: StopReason): DiagnosisReport => ({
    target: goal.target, verdict, stopReason, steps,
    ...(phase === undefined ? {} : { phase }),
    ...(phase === "after-write" ? { recovery: recovery() } : {}),
  });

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
      const currentSteps = steps.slice(phaseStart);

      let decision: Decision;
      try {
        decision = await awaitDecision(decide, {
          goal: "testIds" in goal ? { ...goal, testIds: [...testIds] } : { ...goal },
          evidence: currentSteps.map((step) => ({ ...step, ...(step.write ? { write: copyWriteResult(step.write) } : {}) })),
          capabilities: descriptions.filter(({ kind }) => kind !== "write" || write === undefined),
          ...(write === undefined ? {} : { lastWrite: copyWriteResult(write) }),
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
        const satisfied = phase === "after-write" ? recovery() === "healthy" : verdict === "healthy";
        const result = report(satisfied ? "goal-satisfied" : "policy-stopped");
        if (decision.reason) result.policyReason = decision.reason;
        return result;
      }
      if (typeof decision.id !== "string" || typeof decision.reason !== "string") return report("no-progress");

      const capability = catalog.get(decision.id);
      if (capability === undefined) return report("no-capability");
      if (steps.length >= maxSteps) return report("step-limit");
      const { id, target, question } = capability;
      const step = { id, target, question, reason: decision.reason, ...(phase === undefined ? {} : { phase }) };

      if (capability.kind === "write") {
        if (Object.keys(decision).some((key) => key !== "id" && key !== "reason") || write !== undefined
          || verdict !== "unhealthy" || assessments.get(capability.requires) !== "unhealthy") {
          return report("write-blocked");
        }
        if (maxSteps - steps.length < phaseLimit + 1) return report("step-limit");
        let outcome: Step["outcome"] = "completed";
        try {
          write = readWriteResult(await capability.run(signal));
        } catch {
          // A tool failure after dispatch cannot prove that the action never ran.
          write = { action: "unknown" };
          outcome = "failed";
        }
        const trigger = currentSteps.find(({ id }) => id === capability.requires);
        steps.push({ ...step, outcome, evidenceId: trigger?.evidenceId, write });
        if (write.action !== "not-started" || write.reason === "no-longer-needed"
          || write.reason === "prerequisites-indeterminate") {
          phase = write.action === "not-started" ? "recheck" : "after-write";
          phaseStart = steps.length;
          facts.clear();
          assessments.clear();
          verdict = "indeterminate";
        }
        continue;
      }
      if (currentSteps.some(({ id }) => id === capability.id)) return report("no-progress");

      try {
        if (capability.kind === "read") {
          const fact = await capability.run(signal, capability.timeoutMs);
          const interrupted = interruption();
          if (interrupted !== undefined) {
            steps.push({ ...step, outcome: "interrupted" });
            return report(interrupted);
          }
          if (fact.kind !== capability.evidenceKind || fact.observer !== "local" || !fact.id
            || evidenceIds.has(fact.id)) {
            throw new Error("invalid read evidence");
          }
          facts.set(id, fact);
          evidenceIds.add(fact.id);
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
