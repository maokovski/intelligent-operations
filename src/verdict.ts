import type { CompositeProbeSettings, ProbeVerdict } from "./types.ts";

/** A missing verdict is unknown unless an observed verdict already decides the combination. */
export function combineVerdicts(
  mode: CompositeProbeSettings["mode"], verdicts: readonly (ProbeVerdict | undefined)[],
): ProbeVerdict {
  if (mode === "all" && verdicts.includes("unhealthy")) return "unhealthy";
  if (mode === "any" && verdicts.includes("healthy")) return "healthy";
  if (verdicts.includes(undefined) || verdicts.includes("indeterminate")) return "indeterminate";
  return mode === "all" ? "healthy" : "unhealthy";
}
