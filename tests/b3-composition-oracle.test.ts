import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseBusiness } from "../src/diagnostics/business.ts";
import { combineVerdicts } from "../src/verdict.ts";
import type { BusinessConfig, CommandProbeRunResult, ProbeVerdict, TargetConfig } from "../src/types.ts";

const STATES: readonly ProbeVerdict[] = ["healthy", "unhealthy", "indeterminate"];

/**
 * Independent 3-valued logic Oracle derived from Kleene strong 3-valued logic (R8 §10.5).
 * Does NOT call production combineVerdicts().
 */
function independentThreeValuedOracle(
  mode: "all" | "any",
  inputs: readonly (ProbeVerdict | "not-evaluated")[],
): ProbeVerdict {
  if (inputs.length === 0) {
    throw new Error("Oracle requires at least 1 input");
  }
  if (mode === "all") {
    let hasUnknown = false;
    for (const v of inputs) {
      if (v === "unhealthy") return "unhealthy";
      if (v === "indeterminate" || v === "not-evaluated") hasUnknown = true;
    }
    return hasUnknown ? "indeterminate" : "healthy";
  }
  let hasUnknown = false;
  for (const v of inputs) {
    if (v === "healthy") return "healthy";
    if (v === "indeterminate" || v === "not-evaluated") hasUnknown = true;
  }
  return hasUnknown ? "indeterminate" : "unhealthy";
}

function enumerate4WayCombinations(): ProbeVerdict[][] {
  const combos: ProbeVerdict[][] = [];
  for (const a of STATES) {
    for (const b of STATES) {
      for (const c of STATES) {
        for (const d of STATES) {
          combos.push([a, b, c, d]);
        }
      }
    }
  }
  return combos;
}

function makeControlledLaunchdRunner(
  stateByLabel: ReadonlyMap<string, ProbeVerdict>,
): (argv: readonly string[]) => Promise<CommandProbeRunResult> {
  return async (argv) => {
    const domainTarget = argv[2] ?? "";
    const label = domainTarget.split("/").at(-1) ?? "";
    const desired = stateByLabel.get(label);
    if (desired === "healthy") {
      return {
        exitCode: 0,
        signal: null,
        stdout: "state = running\npid = 4242\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    }
    if (desired === "unhealthy") {
      return {
        exitCode: 0,
        signal: null,
        stdout: "state = not running\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    }
    // indeterminate: malformed/incomplete launchctl output without state =
    return {
      exitCode: 0,
      signal: null,
      stdout: "service = ambiguous\n",
      stderr: "",
      timedOut: false,
      aborted: false,
    };
  };
}

test("independent 3-state oracle covers all 162 4-criteria combinations for all and any", () => {
  const combos = enumerate4WayCombinations();
  assert.equal(combos.length, 81);

  let checked = 0;
  for (const mode of ["all", "any"] as const) {
    for (const combo of combos) {
      const expected = independentThreeValuedOracle(mode, combo);
      const actual = combineVerdicts(mode, combo);
      assert.equal(actual, expected, `mode=${mode} combo=${combo.join(",")}`);
      checked += 1;
    }
  }
  assert.equal(checked, 162);
});

test("diagnoseBusiness matches independent 162-case oracle and distinguishes not-evaluated from indeterminate", async () => {
  const combos = enumerate4WayCombinations();
  const labels = ["svc-a", "svc-b", "svc-c", "svc-d"] as const;
  const targets: TargetConfig[] = labels.map((label) => ({
    name: label,
    probe: { kind: "launchd", label },
  }));

  let checked = 0;
  for (const mode of ["all", "any"] as const) {
    for (const combo of combos) {
      const stateByLabel = new Map<string, ProbeVerdict>(
        labels.map((label, idx) => [label, combo[idx]!]),
      );
      const business: BusinessConfig = {
        name: `biz-${mode}`,
        mode,
        checks: labels.map((label, idx) => ({
          id: `c${idx + 1}`,
          target: label,
          test: "launchd-running",
        })),
      };

      const report = await diagnoseBusiness(business, targets, {
        observation: {
          platform: "darwin",
          commandRunner: makeControlledLaunchdRunner(stateByLabel),
        },
      });

      const expectedVerdict = independentThreeValuedOracle(mode, combo);
      assert.equal(
        report.verdict,
        expectedVerdict,
        `diagnoseBusiness verdict mismatch for mode=${mode} combo=${combo.join(",")}`,
      );

      // Independently compute which prefix of checks should be evaluated before short-circuit.
      const decidingState = mode === "all" ? "unhealthy" : "healthy";
      const firstDecidingIdx = combo.indexOf(decidingState);
      const evaluatedCount = firstDecidingIdx === -1 ? combo.length : firstDecidingIdx + 1;

      for (let i = 0; i < combo.length; i += 1) {
        const checkReport = report.checks[i]!;
        if (i < evaluatedCount) {
          assert.equal(
            checkReport.verdict,
            combo[i],
            `evaluated check c${i + 1} verdict mismatch for mode=${mode} combo=${combo.join(",")}`,
          );
          assert.ok(
            checkReport.evidenceId !== undefined,
            `evaluated check c${i + 1} must retain evidenceId even when indeterminate`,
          );
        } else {
          assert.equal(
            checkReport.verdict,
            "not-evaluated",
            `skipped check c${i + 1} must be not-evaluated (not indeterminate) for mode=${mode} combo=${combo.join(",")}`,
          );
          assert.equal(
            checkReport.evidenceId,
            undefined,
            `skipped check c${i + 1} must not have evidenceId`,
          );
        }
      }

      assert.equal(
        report.stopReason,
        expectedVerdict === "healthy" ? "goal-satisfied" : "policy-stopped",
      );
      assert.equal(
        "policyReason" in report ? report.policyReason : undefined,
        expectedVerdict === "indeterminate" ? "conditions-exhausted" : "combination-decided",
      );

      checked += 1;
    }
  }
  assert.equal(checked, 162);
});
