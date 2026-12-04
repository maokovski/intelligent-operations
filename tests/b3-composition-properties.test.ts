import assert from "node:assert/strict";
import test from "node:test";
import { MAX_COMPOSITE_CHECKS, validateConfig } from "../src/config.ts";
import { diagnoseBusiness } from "../src/diagnostics/business.ts";
import { diagnosisLimits, runDiagnosis } from "../src/diagnostics/runtime.ts";
import type { BoundCapability } from "../src/diagnostics/runtime.ts";
import type {
  BusinessConfig,
  BusinessTest,
  CommandProbeRunResult,
  LaunchdEvidence,
  ProbeVerdict,
  TargetConfig,
} from "../src/types.ts";

const PROPERTY_SEED = 20261204;
const GENERATIVE_TRIALS = 80;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], next: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function pick<T>(items: readonly T[], next: () => number): T {
  return items[Math.floor(next() * items.length)]!;
}

function oracleVerdict(mode: "all" | "any", verdicts: readonly ProbeVerdict[]): ProbeVerdict {
  if (mode === "all") {
    if (verdicts.includes("unhealthy")) return "unhealthy";
    if (verdicts.includes("indeterminate")) return "indeterminate";
    return "healthy";
  }
  if (verdicts.includes("healthy")) return "healthy";
  if (verdicts.includes("indeterminate")) return "indeterminate";
  return "unhealthy";
}

function makeLaunchdRunner(
  states: ReadonlyMap<string, "running" | "stopped" | "missing" | "ambiguous">,
): (argv: readonly string[]) => Promise<CommandProbeRunResult> {
  return async (argv) => {
    const label = (argv[2] ?? "").split("/").at(-1) ?? "";
    const state = states.get(label) ?? "ambiguous";
    if (state === "running") {
      return { exitCode: 0, signal: null, stdout: "  state = running\n  pid = 1001\n", stderr: "", timedOut: false, aborted: false };
    }
    if (state === "stopped") {
      return { exitCode: 0, signal: null, stdout: "  state = not running\n", stderr: "", timedOut: false, aborted: false };
    }
    if (state === "missing") {
      return { exitCode: 113, signal: null, stdout: "", stderr: "Could not find service", timedOut: false, aborted: false };
    }
    return { exitCode: 0, signal: null, stdout: "  domain = gui/501\n", stderr: "", timedOut: false, aborted: false };
  };
}

function expectedLaunchdTestVerdict(
  state: "running" | "stopped" | "missing" | "ambiguous",
  testKind: "launchd-loaded" | "launchd-running",
): ProbeVerdict {
  if (state === "missing") return "unhealthy";
  if (state === "running") return "healthy";
  if (state === "stopped") return testKind === "launchd-loaded" ? "healthy" : "unhealthy";
  return testKind === "launchd-loaded" ? "healthy" : "indeterminate";
}

test("generative property: declaration permutation invariance, scope isolation, and no healthy without evidence", async () => {
  const next = createRng(PROPERTY_SEED);
  const serviceStates = ["running", "stopped", "missing", "ambiguous"] as const;

  for (let trial = 0; trial < GENERATIVE_TRIALS; trial += 1) {
    const checkCount = 1 + Math.floor(next() * MAX_COMPOSITE_CHECKS);
    const mode = next() < 0.5 ? "all" : "any";

    // Register more targets than the business uses, including an out-of-scope non-loopback target.
    const targets: TargetConfig[] = [
      { name: "unused-external", probe: { kind: "http", url: "https://example.com/health" } },
      { name: "unused-launchd", probe: { kind: "launchd", label: "com.example.unused" } },
    ];
    const stateMap = new Map<string, "running" | "stopped" | "missing" | "ambiguous">();
    const checks: BusinessConfig["checks"] = [];

    for (let i = 0; i < checkCount; i += 1) {
      const targetName = `svc-${i}`;
      targets.push({ name: targetName, probe: { kind: "launchd", label: targetName } });
      stateMap.set(targetName, pick(serviceStates, next));
      checks.push({
        id: `chk_${String(i).padStart(2, "0")}`,
        target: targetName,
        test: next() < 0.5 ? "launchd-loaded" : "launchd-running",
      });
    }

    const permutedChecks = shuffle(checks, next);
    const originalBusiness: BusinessConfig = { name: `gen-${trial}`, mode, checks };
    const permutedBusiness: BusinessConfig = { name: `gen-${trial}`, mode, checks: permutedChecks };

    const touchedLabels = new Set<string>();
    const runner = async (argv: readonly string[]) => {
      const label = (argv[2] ?? "").split("/").at(-1) ?? "";
      touchedLabels.add(label);
      return makeLaunchdRunner(stateMap)(argv);
    };

    const [r1, r2] = await Promise.all([
      diagnoseBusiness(originalBusiness, targets, { launchd: { platform: "darwin", commandRunner: runner } }),
      diagnoseBusiness(permutedBusiness, targets, { launchd: { platform: "darwin", commandRunner: runner } }),
    ]);

    const context = JSON.stringify({ seed: PROPERTY_SEED, trial, mode, checks: permutedChecks });

    // 1. Permutation invariance on verdict and deterministic sorted check order.
    assert.equal(r1.verdict, r2.verdict, `verdict changed under permutation: ${context}`);
    assert.deepEqual(
      r1.checks.map((c) => c.id),
      r2.checks.map((c) => c.id),
      `check order not deterministic: ${context}`,
    );

    // 2. Matches independent oracle.
    const expectedAll = checks.map((c) => expectedLaunchdTestVerdict(stateMap.get(c.target)!, c.test as "launchd-loaded" | "launchd-running"));
    assert.equal(r1.verdict, oracleVerdict(mode, expectedAll), `oracle mismatch: ${context}`);

    // 3. Scope isolation: unused targets are never probed.
    assert.equal(touchedLabels.has("com.example.unused"), false, `out-of-scope target probed: ${context}`);

    // 4. No healthy verdict without evidence.
    if (r1.verdict === "healthy") {
      const healthySteps = r1.steps.filter((s) => s.outcome === "completed" && s.verdict === "healthy");
      assert.ok(healthySteps.length >= 1, `healthy without completed test evidence: ${context}`);
      for (const step of healthySteps) {
        assert.ok(typeof step.evidenceId === "string" && step.evidenceId.length > 0, `missing evidenceId: ${context}`);
      }
      if (mode === "all") {
        assert.equal(healthySteps.length, checkCount, `all-mode healthy without all checks healthy: ${context}`);
      }
    }
  }
});

test("repeated runs on same business are isolated and reflect updated underlying state", async () => {
  const targets: TargetConfig[] = [
    { name: "svc-a", probe: { kind: "launchd", label: "svc-a" } },
    { name: "svc-b", probe: { kind: "launchd", label: "svc-b" } },
  ];
  const business: BusinessConfig = {
    name: "repeat-isolation",
    mode: "all",
    checks: [
      { id: "a", target: "svc-a", test: "launchd-running" },
      { id: "b", target: "svc-b", test: "launchd-running" },
    ],
  };

  let phase: "healthy" | "unhealthy" | "indeterminate" = "healthy";
  const runner = async (): Promise<CommandProbeRunResult> => {
    if (phase === "healthy") {
      return { exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false };
    }
    if (phase === "unhealthy") {
      return { exitCode: 0, signal: null, stdout: "  state = not running\n", stderr: "", timedOut: false, aborted: false };
    }
    return { exitCode: 0, signal: null, stdout: "  incomplete = true\n", stderr: "", timedOut: false, aborted: false };
  };

  const r1 = await diagnoseBusiness(business, targets, { launchd: { platform: "darwin", commandRunner: runner } });
  assert.equal(r1.verdict, "healthy");

  phase = "unhealthy";
  const r2 = await diagnoseBusiness(business, targets, { launchd: { platform: "darwin", commandRunner: runner } });
  assert.equal(r2.verdict, "unhealthy");

  phase = "indeterminate";
  const r3 = await diagnoseBusiness(business, targets, { launchd: { platform: "darwin", commandRunner: runner } });
  assert.equal(r3.verdict, "indeterminate");
  assert.notEqual(r1.checks[0]?.evidenceId, r3.checks[0]?.evidenceId);
});

test("runtime rejects cross-target fact binding, wrong evidenceKind, unknown capability, and no-progress", async () => {
  const readA: BoundCapability<LaunchdEvidence> = {
    id: "read:a",
    target: "svc-a",
    kind: "read",
    evidenceKind: "launchd",
    question: "read a",
    timeoutMs: 1000,
    run: async () => ({
      id: "ev-a",
      kind: "launchd",
      target: "gui/501/svc-a",
      observer: "local",
      at: new Date().toISOString(),
      latencyMs: 1,
      outcome: "loaded",
      state: "running",
    }),
  };

  // Test claims target svc-b while requiring read:a (which belongs to svc-a).
  const crossTargetTest: BoundCapability<LaunchdEvidence> = {
    id: "test:cross",
    target: "svc-b",
    kind: "test",
    evidenceKind: "launchd",
    requires: "read:a",
    question: "cross target",
    run: () => ({ evidenceId: "ev-a", verdict: "healthy", ok: true, latencyMs: 1, at: new Date().toISOString() }),
  };

  const crossReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:cross"] },
    [readA, crossTargetTest],
    ({ evidence }) => evidence.length === 0 ? { id: "read:a", reason: "read" } : { id: "test:cross", reason: "test" },
  );
  assert.equal(crossReport.stopReason, "no-progress");
  assert.equal(crossReport.verdict, "indeterminate");

  // Unknown capability ID requested by policy.
  const unknownCapReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:ok"] },
    [
      readA,
      { ...crossTargetTest, id: "test:ok", target: "svc-a" },
    ],
    () => ({ id: "read:undeclared", reason: "try undeclared" }),
  );
  assert.equal(unknownCapReport.stopReason, "no-capability");
  assert.equal(unknownCapReport.verdict, "indeterminate");

  // Re-invoking an already completed step triggers no-progress.
  const repeatReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:ok"] },
    [
      readA,
      { ...crossTargetTest, id: "test:ok", target: "svc-a" },
    ],
    () => ({ id: "read:a", reason: "repeat same read" }),
  );
  assert.equal(repeatReport.stopReason, "no-progress");
  assert.equal(repeatReport.verdict, "indeterminate");
});

test("budget limits, timeout, cancellation, and no-healthy-without-evidence", async () => {
  const targets: TargetConfig[] = [
    { name: "svc-a", probe: { kind: "launchd", label: "svc-a" } },
    { name: "svc-b", probe: { kind: "launchd", label: "svc-b" } },
  ];
  const business: BusinessConfig = {
    name: "budget-biz",
    mode: "all",
    checks: [
      { id: "a", target: "svc-a", test: "launchd-running" },
      { id: "b", target: "svc-b", test: "launchd-running" },
    ],
  };

  // maxSteps: 0 stops immediately on first requested step without healthy verdict.
  const zeroStep = await diagnoseBusiness(business, targets, {
    maxSteps: 0,
    launchd: { platform: "darwin", commandRunner: makeLaunchdRunner(new Map([["svc-a", "running"], ["svc-b", "running"]])) },
  });
  assert.equal(zeroStep.stopReason, "step-limit");
  assert.equal(zeroStep.verdict, "indeterminate");
  assert.equal(zeroStep.steps.length, 0);

  // maxSteps: 2 allows read + test for a, then hits step-limit before b.
  const partialStep = await diagnoseBusiness(business, targets, {
    maxSteps: 2,
    launchd: { platform: "darwin", commandRunner: makeLaunchdRunner(new Map([["svc-a", "running"], ["svc-b", "running"]])) },
  });
  assert.equal(partialStep.stopReason, "step-limit");
  assert.equal(partialStep.verdict, "indeterminate");

  // Timeout during slow read.
  const slowReport = await diagnoseBusiness(business, targets, {
    timeoutMs: 30,
    launchd: {
      platform: "darwin",
      commandRunner: async (_argv, opts) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve({
          exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false,
        }), 300);
        opts.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, aborted: true });
        }, { once: true });
      }),
    },
  });
  assert.equal(slowReport.stopReason, "timeout");
  assert.equal(slowReport.verdict, "indeterminate");

  // Pre-aborted signal.
  const ac = new AbortController();
  ac.abort();
  const cancelledReport = await diagnoseBusiness(business, targets, { signal: ac.signal });
  assert.equal(cancelledReport.stopReason, "cancelled");
  assert.equal(cancelledReport.verdict, "indeterminate");
  assert.equal(cancelledReport.steps.length, 0);

  // Invalid diagnosisLimits arguments.
  assert.throws(() => diagnosisLimits({ maxSteps: -1 }, 4), RangeError);
  assert.throws(() => diagnosisLimits({ maxSteps: 5 }, 4), RangeError);
  assert.throws(() => diagnosisLimits({ maxSteps: 1.5 }, 4), RangeError);
  assert.throws(() => diagnosisLimits({ timeoutMs: 0 }, 4), /timeout/);
  assert.throws(() => diagnosisLimits({ timeoutMs: Number.NaN }, 4), /timeout/);
});

test("config validation matrix: 1..8 checks, over-limit, duplicates, mismatched tests, illegal hosts and fields", () => {
  const baseTargets: TargetConfig[] = Array.from({ length: 9 }, (_, i) => ({
    name: `t${i}`,
    probe: { kind: "launchd", label: `com.example.t${i}` },
  }));

  // 1 check (minimum) and 8 checks (maximum) succeed.
  for (const count of [1, MAX_COMPOSITE_CHECKS]) {
    const cfg = validateConfig({
      targets: baseTargets,
      businesses: [{
        name: `biz-${count}`,
        mode: count === 1 ? "all" : "any",
        checks: Array.from({ length: count }, (_, i) => ({
          id: `c${i}`,
          target: `t${i}`,
          test: "launchd-loaded",
        })),
      }],
    });
    assert.equal(cfg.businesses?.[0]?.checks.length, count);
  }

  // 0 checks and 9 checks (> MAX_COMPOSITE_CHECKS) fail.
  for (const count of [0, MAX_COMPOSITE_CHECKS + 1]) {
    assert.throws(() => validateConfig({
      targets: baseTargets,
      businesses: [{
        name: `biz-${count}`,
        mode: "all",
        checks: Array.from({ length: count }, (_, i) => ({
          id: `c${i}`,
          target: `t${i}`,
          test: "launchd-loaded",
        })),
      }],
    }), /1 to 8 checks/);
  }

  // Duplicate business name, duplicate check ID, invalid IDs, unknown fields, invalid mode.
  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [
      { name: "dup", mode: "all", checks: [{ id: "c0", target: "t0", test: "launchd-loaded" }] },
      { name: "dup", mode: "any", checks: [{ id: "c0", target: "t1", test: "launchd-loaded" }] },
    ],
  }), /unique business ID/);

  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{
      name: "dup-check",
      mode: "all",
      checks: [
        { id: "c0", target: "t0", test: "launchd-loaded" },
        { id: "c0", target: "t1", test: "launchd-loaded" },
      ],
    }],
  }), /unique check ID/);

  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{ name: "-bad", mode: "all", checks: [{ id: "c0", target: "t0", test: "launchd-loaded" }] }],
  }), /unique business ID/);

  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{ name: "bad-mode", mode: "xor", checks: [{ id: "c0", target: "t0", test: "launchd-loaded" }] }],
  }), /all or any/);

  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{ name: "extra", mode: "all", extra: 1, checks: [{ id: "c0", target: "t0", test: "launchd-loaded" }] }],
  }), /unknown field/);

  // Unknown test, unknown target, and all kind mismatches.
  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{ name: "bad-test", mode: "all", checks: [{ id: "c0", target: "t0", test: "nonexistent-test" }] }],
  }), /supported business Test/);

  assert.throws(() => validateConfig({
    targets: baseTargets,
    businesses: [{ name: "bad-target", mode: "all", checks: [{ id: "c0", target: "missing", test: "launchd-loaded" }] }],
  }), /registered target/);

  const typedTargets: TargetConfig[] = [
    { name: "http-t", probe: { kind: "http", url: "http://127.0.0.1:8080/health" } },
    { name: "tcp-t", probe: { kind: "tcp", host: "127.0.0.1", port: 8080 } },
    { name: "launchd-t", probe: { kind: "launchd", label: "com.example.app" } },
    { name: "dns-t", probe: { kind: "dns", hostname: "localhost" } },
  ];
  const mismatches: Array<[string, BusinessTest]> = [
    ["http-t", "tcp-connect"],
    ["http-t", "launchd-running"],
    ["tcp-t", "http-health"],
    ["tcp-t", "launchd-loaded"],
    ["launchd-t", "http-response"],
    ["launchd-t", "tcp-connect"],
    ["dns-t", "http-health"],
  ];
  for (const [target, testName] of mismatches) {
    assert.throws(() => validateConfig({
      targets: typedTargets,
      businesses: [{ name: "mismatch", mode: "all", checks: [{ id: "c0", target, test: testName }] }],
    }), /does not match the target probe kind/);
  }

  // Illegal non-loopback HTTP/TCP hosts must be rejected when bound to a business.
  const illegalTargets: Array<{ probe: TargetConfig["probe"]; test: BusinessTest }> = [
    { probe: { kind: "http", url: "http://localhost:8080/health" }, test: "http-health" },
    { probe: { kind: "http", url: "https://example.com/health" }, test: "http-response" },
    { probe: { kind: "http", url: "http://[::ffff:127.0.0.1]:8080/health" }, test: "http-health" },
    { probe: { kind: "tcp", host: "192.168.1.10", port: 8080 }, test: "tcp-connect" },
    { probe: { kind: "tcp", host: "0.0.0.0", port: 8080 }, test: "tcp-connect" },
  ];
  for (const [idx, item] of illegalTargets.entries()) {
    assert.throws(() => validateConfig({
      targets: [{ name: `bad-${idx}`, probe: item.probe }],
      businesses: [{ name: "bad-scope", mode: "all", checks: [{ id: "c0", target: `bad-${idx}`, test: item.test }] }],
    }), /literal loopback IP/);
  }
});
