import { validateBusinessProbeScope } from "../config.ts";
import type { BusinessConfig, TargetConfig } from "../types.ts";
import { combineVerdicts } from "../verdict.ts";
import { bindRead, bindTest, envProxyEnabled } from "./probes.ts";
import type { DiagnosticFact, LaunchdOptions } from "./probes.ts";
import { diagnosisLimits, runDiagnosis } from "./runtime.ts";
import type { BoundCapability, Decide, DiagnosisOptions } from "./runtime.ts";

const decideBusiness: Decide = ({ goal, evidence, capabilities }) => {
  if (!("testIds" in goal)) return { stop: true };
  const completed = new Map(evidence.filter(({ outcome }) => outcome === "completed").map((step) => [step.id, step]));
  if (combineVerdicts(goal.mode, goal.testIds.map((id) => completed.get(id)?.verdict)) !== "indeterminate") {
    return { stop: true, reason: "combination-decided" };
  }
  const pending = goal.testIds.filter((id) => !completed.has(id));
  if (pending.length === 0) return { stop: true, reason: "conditions-exhausted" };
  const tests = capabilities.filter((capability) => capability.kind === "test")
    .filter(({ id }) => pending.includes(id));
  const ready = tests.find((test) => completed.has(test.requires));
  if (ready !== undefined) return { id: ready.id, reason: "required-evidence-available" };
  const next = tests[0];
  return next === undefined ? { stop: true } : { id: next.requires, reason: "required-evidence-missing" };
};

/** Binds a business and its targets from the same validated configuration. */
export async function diagnoseBusiness(
  business: BusinessConfig, targets: readonly TargetConfig[],
  options: DiagnosisOptions & { launchd?: LaunchdOptions } = {},
) {
  diagnosisLimits(options, 2 * business.checks.length);
  const checks = [...business.checks].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const httpHealthTargets = new Set(checks.filter(({ test }) => test === "http-health").map(({ target }) => target));
  const readings = new Map<string, BoundCapability<DiagnosticFact>>();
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
  const blocked = options.signal?.aborted ? "cancelled"
    : [...readings.values()].some(({ evidenceKind }) => evidenceKind === "http") && envProxyEnabled() ? "proxy-enabled"
    : undefined;
  const report = blocked === undefined
    ? await runDiagnosis(goal, [...readings.values(), ...tests], decideBusiness, options)
    : { target: goal.target, verdict: "indeterminate" as const, stopReason: blocked, steps: [] };
  const results = new Map(report.steps.filter(({ verdict }) => verdict !== undefined).map((step) => [step.id, step]));
  return {
    ...report,
    mode: business.mode,
    checks: checks.map(({ id, target, test }) => {
      const observed = results.get(id);
      return { id, target, test, verdict: observed?.verdict ?? "not-evaluated", evidenceId: observed?.evidenceId };
    }),
  };
}
