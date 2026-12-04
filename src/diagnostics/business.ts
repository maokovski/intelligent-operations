import { validateBusinessProbeScope } from "../config.ts";
import type { BusinessConfig, TargetConfig, WriteConfirmation } from "../types.ts";
import { combineVerdicts } from "../verdict.ts";
import { bindRead, bindTest, envProxyEnabled } from "./probes.ts";
import type { DiagnosticFact, LaunchdOptions } from "./probes.ts";
import { diagnosisLimits, runDiagnosis } from "./runtime.ts";
import type { BoundRead, BoundWrite, Decide, DiagnosisOptions, DiagnosisReport } from "./runtime.ts";

const decideBusiness = (requiredTest?: string): Decide => ({ goal, evidence, capabilities }) => {
  if (!("testIds" in goal)) return { stop: true };
  const completed = new Map(evidence.filter(({ outcome }) => outcome === "completed").map((step) => [step.id, step]));
  const verdict = combineVerdicts(goal.mode, goal.testIds.map((id) => completed.get(id)?.verdict));
  const write = capabilities.find(({ kind }) => kind === "write");
  const triggerId = write?.kind === "write" ? write.requires : requiredTest;
  const trigger = triggerId === undefined ? undefined : completed.get(triggerId);
  if (verdict === "unhealthy" && write !== undefined && trigger?.verdict === "unhealthy") {
    return { id: write.id, reason: "business-and-write-condition-failed" };
  }
  const needsTrigger = verdict === "unhealthy" && triggerId !== undefined && trigger === undefined;
  if (verdict !== "indeterminate" && !needsTrigger) {
    return { stop: true, reason: "combination-decided" };
  }
  const pending = needsTrigger ? [triggerId] : goal.testIds.filter((id) => !completed.has(id));
  if (pending.length === 0) return { stop: true, reason: "conditions-exhausted" };
  const tests = capabilities.filter((capability) => capability.kind === "test")
    .filter(({ id }) => pending.includes(id));
  const ready = tests.find((test) => completed.has(test.requires));
  if (ready !== undefined) return { id: ready.id, reason: "required-evidence-available" };
  const next = tests[0];
  return next === undefined ? { stop: true } : { id: next.requires, reason: "required-evidence-missing" };
};

type BusinessOptions = DiagnosisOptions & { launchd?: LaunchdOptions };
// Binding only constructs a capability. Side effects belong in the capability's run method.
type BindBusinessWrite = (
  target: TargetConfig, requires: string, targets: readonly TargetConfig[],
  confirm: (signal: AbortSignal) => Promise<WriteConfirmation>,
) => BoundWrite;

async function runBusiness(
  business: BusinessConfig, targets: readonly TargetConfig[],
  options: BusinessOptions, bindWrite?: BindBusinessWrite,
) {
  diagnosisLimits(options, bindWrite === undefined ? 2 * business.checks.length : 4 * business.checks.length + 1);
  const checks = [...business.checks].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const httpHealthTargets = new Set(checks.filter(({ test }) => test === "http-health").map(({ target }) => target));
  const readings = new Map<string, BoundRead<DiagnosticFact>>();
  const tests = checks.map(({ id, target, test }) => {
    const registered = targets.find(({ name }) => name === target);
    if (registered === undefined) throw new Error("business target is not registered");
    const readId = `read:${target}`;
    if (!readings.has(readId)) {
      validateBusinessProbeScope(registered.probe, "business target");
      readings.set(readId, bindRead(registered, readId, {
        launchd: options.launchd, readHttpBody: httpHealthTargets.has(target),
      }));
    }
    return bindTest(registered, id, test, readId);
  });

  const goal = { target: business.name, mode: business.mode, testIds: checks.map(({ id }) => id) };
  const readsAndTests = [...readings.values(), ...tests];
  let write: BoundWrite | undefined;
  if (bindWrite !== undefined) {
    const binding = business.write;
    const target = targets.find(({ name }) => name === binding?.target);
    if (binding === undefined || target === undefined) throw new Error("business has no registered Write binding");
    write = bindWrite(target, binding.when, targets, async (signal) => {
      const confirmation = await runDiagnosis(goal, readsAndTests, decideBusiness(binding.when), { signal });
      if (signal.aborted) return "indeterminate";
      const trigger = confirmation.steps.find(({ id }) => id === binding.when)?.verdict;
      if (confirmation.verdict === "healthy" || trigger === "healthy") return "not-needed";
      return confirmation.verdict === "unhealthy" && trigger === "unhealthy" ? "required" : "indeterminate";
    });
    if (write.kind !== "write" || write.target !== binding.target || write.requires !== binding.when) {
      throw new Error("Write capability does not match the business binding");
    }
  }
  const proxyEnabled = [...readings.values()].some(({ evidenceKind }) => evidenceKind === "http") && envProxyEnabled();
  const blocked = options.signal?.aborted ? "cancelled" : proxyEnabled ? "proxy-enabled" : undefined;
  const report: Omit<DiagnosisReport, "stopReason"> & { stopReason: DiagnosisReport["stopReason"] | "proxy-enabled" } = blocked === undefined
    ? await runDiagnosis(goal, [...readsAndTests, ...(write === undefined ? [] : [write])], decideBusiness(), options)
    : { target: goal.target, verdict: "indeterminate" as const, stopReason: blocked, steps: [] };
  const results = new Map(report.steps.filter(({ verdict, phase }) => verdict !== undefined &&
    phase === report.phase).map((step) => [step.id, step]));
  return {
    ...report,
    mode: business.mode,
    checks: checks.map(({ id, target, test }) => {
      const observed = results.get(id);
      return { id, target, test, verdict: observed?.verdict ?? "not-evaluated", evidenceId: observed?.evidenceId };
    }),
  };
}

/** Binds a read-only business and its targets from the same validated configuration. */
export function diagnoseBusiness(business: BusinessConfig, targets: readonly TargetConfig[], options: BusinessOptions = {}) {
  return runBusiness(business, targets, options);
}

/** The caller selects the trusted adapter. The business declaration limits its target and trigger. */
export function handleBusiness(
  business: BusinessConfig, targets: readonly TargetConfig[], bindWrite: BindBusinessWrite, options: BusinessOptions = {},
) {
  return runBusiness(business, targets, options, bindWrite);
}
