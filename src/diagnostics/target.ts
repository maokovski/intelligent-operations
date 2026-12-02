import { probe } from "../monitor/probe.ts";
import type { ProbeEvent, TargetConfig } from "../types.ts";
import { runDiagnosis, type DiagnosisChooser, type DiagnosisVerdict } from "./logic.ts";

const GOAL = "goal";
const SUPPORT_LIMIT = 7;
const FOLLOW_UP_VERDICTS = ["unhealthy", "indeterminate"] as const;

function toVerdict(value: unknown): DiagnosisVerdict {
  const event = value as ProbeEvent;
  if (event.indeterminate === true) return "indeterminate";
  return event.ok ? "healthy" : "unhealthy";
}

export async function diagnoseTarget(
  target: TargetConfig,
  allTargets: readonly TargetConfig[],
  signal: AbortSignal,
  choose?: DiagnosisChooser,
) {
  const dependencies = target.dependsOn ?? [];
  const support = dependencies.slice(0, SUPPORT_LIMIT).map((name, index) => {
    const dependency = allTargets.find((candidate) => candidate.name === name);
    if (dependency === undefined) throw new TypeError("Unknown diagnostic dependency");
    return { id: `dependency-${index + 1}`, target: dependency };
  });
  const planned = [{ id: GOAL, target }, ...support];
  // Known failures use the configured dependency order. Optional inference is for uncertain evidence.
  const followUps = choose === undefined ? FOLLOW_UP_VERDICTS : (["unhealthy"] as const);
  const result = await runDiagnosis({
    start: GOAL,
    goal: GOAL,
    signal,
    ...(choose === undefined ? {} : { choose }),
    maxSteps: 1 + SUPPORT_LIMIT,
    checks: planned.map(({ id, target }) => ({
      id,
      read: (signal) => probe(target, { signal }),
      test: toVerdict,
    })),
    rules: support.flatMap(({ id }) =>
      followUps.map((verdict) => ({ when: { [GOAL]: verdict }, next: id }))),
  });

  const observations = result.observations.map((observation) => ({
    ...observation,
    target: planned.find(({ id }) => id === observation.id)!.target.name,
    reason: observation.id === GOAL ? "selected-target"
      : result.verdict === "unhealthy" ? "target-unhealthy"
      : "target-indeterminate",
  }));
  const observed = new Set(observations.map((observation) => observation.target));
  return {
    target: target.name,
    verdict: result.verdict,
    stopReason: result.stopReason,
    observations,
    unobservedDependencies: dependencies.filter((name) => !observed.has(name)),
  };
}
