import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo } from "node:net";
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
  TcpEvidence,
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
  onCall?: (label: string) => void,
): (argv: readonly string[]) => Promise<CommandProbeRunResult> {
  return async (argv) => {
    const label = (argv[2] ?? "").split("/").at(-1) ?? "";
    onCall?.(label);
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

test("mixed HTTP/TCP/launchd interleaved composition verifies evidence-first reuse, per-target single Read, and short-circuit zero I/O", async () => {
  let httpHits = 0;
  let tcpHits = 0;
  let launchdHits = 0;
  let httpHealthy = true;

  const httpServer = createHttpServer((_req, res) => {
    httpHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: httpHealthy ? "ok" : "degraded" }));
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpPort = (httpServer.address() as AddressInfo).port;

  const tcpServer = createTcpServer((socket) => {
    tcpHits += 1;
    socket.end();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  const tcpPort = (tcpServer.address() as AddressInfo).port;

  const interleavedChecks: BusinessConfig["checks"] = [
    { id: "01-http-resp", target: "svc-http", test: "http-response" },
    { id: "02-launchd-loaded", target: "svc-launchd", test: "launchd-loaded" },
    { id: "03-tcp-port", target: "svc-tcp", test: "tcp-connect" },
    { id: "04-http-health", target: "svc-http", test: "http-health" },
    { id: "05-launchd-running", target: "svc-launchd", test: "launchd-running" },
  ];
  const reversedChecks = [...interleavedChecks].reverse();

  const targets: TargetConfig[] = [
    {
      name: "svc-http",
      probe: {
        kind: "http",
        url: `http://127.0.0.1:${httpPort}/health`,
        expectedStatus: 200,
        jsonEquals: [{ path: ["status"], equals: "ok" }],
        timeoutMs: 1500,
      },
    },
    { name: "svc-tcp", probe: { kind: "tcp", host: "127.0.0.1", port: tcpPort, timeoutMs: 1500 } },
    { name: "svc-launchd", probe: { kind: "launchd", label: "com.example.mixed", timeoutMs: 1500 } },
  ];

  let launchdState: "running" | "stopped" | "missing" = "running";
  const runner = makeLaunchdRunner(
    new Map([["com.example.mixed", "running"]]),
  );
  const dynamicLaunchdRunner = async (argv: readonly string[]) => {
    launchdHits += 1;
    return makeLaunchdRunner(new Map([["com.example.mixed", launchdState]]))(argv);
  };
  void runner;

  try {
    // Scenario A: all healthy, reversed declaration order -> evidence-first reuse executes 04-http-health before launchd,
    // and 05-launchd-running before tcp; each target Read happens exactly once.
    httpHits = 0; tcpHits = 0; launchdHits = 0;
    httpHealthy = true; launchdState = "running";
    const allHealthy = await diagnoseBusiness(
      { name: "mixed-all", mode: "all", checks: reversedChecks },
      targets,
      { observation: { platform: "darwin", commandRunner: dynamicLaunchdRunner } },
    );
    assert.equal(allHealthy.verdict, "healthy");
    assert.equal(httpHits, 1);
    assert.equal(launchdHits, 1);
    assert.equal(tcpHits, 1);
    assert.deepEqual(
      allHealthy.steps.map((s) => s.id),
      [
        "read:svc-http",
        "01-http-resp",
        "04-http-health",
        "read:svc-launchd",
        "02-launchd-loaded",
        "05-launchd-running",
        "read:svc-tcp",
        "03-tcp-port",
      ],
    );
    assert.deepEqual(allHealthy.checks.map((c) => c.id), interleavedChecks.map((c) => c.id));
    assert.equal(allHealthy.checks[0]!.evidenceId, allHealthy.checks[3]!.evidenceId);
    assert.equal(allHealthy.checks[1]!.evidenceId, allHealthy.checks[4]!.evidenceId);

    // Scenario B: all mode, HTTP 200 but bad JSON -> 04-http-health short-circuits before launchd and TCP (zero extra I/O).
    httpHits = 0; tcpHits = 0; launchdHits = 0;
    httpHealthy = false; launchdState = "running";
    const httpFailShort = await diagnoseBusiness(
      { name: "mixed-all", mode: "all", checks: reversedChecks },
      targets,
      { observation: { platform: "darwin", commandRunner: dynamicLaunchdRunner } },
    );
    assert.equal(httpFailShort.verdict, "unhealthy");
    assert.equal(httpHits, 1);
    assert.equal(launchdHits, 0);
    assert.equal(tcpHits, 0);
    assert.deepEqual(httpFailShort.steps.map((s) => s.id), ["read:svc-http", "01-http-resp", "04-http-health"]);
    assert.deepEqual(
      httpFailShort.checks.map((c) => c.verdict),
      ["healthy", "not-evaluated", "not-evaluated", "unhealthy", "not-evaluated"],
    );

    // Scenario C: all mode, HTTP healthy + launchd loaded but stopped -> 05-launchd-running short-circuits before TCP.
    httpHits = 0; tcpHits = 0; launchdHits = 0;
    httpHealthy = true; launchdState = "stopped";
    const launchdFailShort = await diagnoseBusiness(
      { name: "mixed-all", mode: "all", checks: interleavedChecks },
      targets,
      { observation: { platform: "darwin", commandRunner: dynamicLaunchdRunner } },
    );
    assert.equal(launchdFailShort.verdict, "unhealthy");
    assert.equal(httpHits, 1);
    assert.equal(launchdHits, 1);
    assert.equal(tcpHits, 0);
    assert.deepEqual(
      launchdFailShort.steps.map((s) => s.id),
      ["read:svc-http", "01-http-resp", "04-http-health", "read:svc-launchd", "02-launchd-loaded", "05-launchd-running"],
    );
    assert.equal(launchdFailShort.checks[2]!.verdict, "not-evaluated");

    // Scenario D: any mode, HTTP hangs past probe timeout -> 01-http-resp & 04-http-health both consume the single timed-out HTTP Read,
    // then 02-launchd-loaded passes and short-circuits before 05-launchd-running and TCP (zero TCP I/O, zero freePort race).
    let hangingHttpHits = 0;
    let releaseHanging: (() => void) | undefined;
    const hangingHttpServer = createHttpServer((_req, res) => {
      hangingHttpHits += 1;
      releaseHanging = () => {
        if (!res.destroyed) res.destroy();
      };
    });
    await new Promise<void>((r) => hangingHttpServer.listen(0, "127.0.0.1", r));
    const hangingHttpPort = (hangingHttpServer.address() as AddressInfo).port;
    try {
      const unreachableTargets: TargetConfig[] = [
        { ...targets[0]!, probe: { kind: "http", url: `http://127.0.0.1:${hangingHttpPort}/health`, timeoutMs: 100 } },
        targets[1]!,
        targets[2]!,
      ];
      tcpHits = 0; launchdHits = 0;
      launchdState = "stopped"; // loaded = healthy, running = unhealthy
      const anyFallback = await diagnoseBusiness(
        { name: "mixed-any", mode: "any", checks: reversedChecks },
        unreachableTargets,
        { observation: { platform: "darwin", commandRunner: dynamicLaunchdRunner } },
      );
      assert.equal(anyFallback.verdict, "healthy");
      assert.equal(hangingHttpHits, 1);
      assert.equal(launchdHits, 1);
      assert.equal(tcpHits, 0);
      assert.deepEqual(
        anyFallback.steps.map((s) => s.id),
        ["read:svc-http", "01-http-resp", "04-http-health", "read:svc-launchd", "02-launchd-loaded"],
      );
      assert.deepEqual(
        anyFallback.checks.map((c) => c.verdict),
        ["unhealthy", "healthy", "not-evaluated", "unhealthy", "not-evaluated"],
      );
    } finally {
      releaseHanging?.();
      hangingHttpServer.closeAllConnections?.();
      await new Promise<void>((r) => hangingHttpServer.close(() => r()));
    }
  } finally {
    await new Promise<void>((r) => httpServer.close(() => r()));
    await new Promise<void>((r) => tcpServer.close(() => r()));
  }
});

test("generative property: declaration permutation invariance, expected ID order, observable scope isolation, and no healthy without evidence", async () => {
  const next = createRng(PROPERTY_SEED);
  const serviceStates = ["running", "stopped", "missing", "ambiguous"] as const;

  let unusedHttpHits = 0;
  const unusedHttpServer = createHttpServer((_req, res) => {
    unusedHttpHits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => unusedHttpServer.listen(0, "127.0.0.1", r));
  const unusedHttpPort = (unusedHttpServer.address() as AddressInfo).port;

  try {
    for (let trial = 0; trial < GENERATIVE_TRIALS; trial += 1) {
      const checkCount = 1 + Math.floor(next() * MAX_COMPOSITE_CHECKS);
      const mode = next() < 0.5 ? "all" : "any";

      const targets: TargetConfig[] = [
        { name: "unused-local-http", probe: { kind: "http", url: `http://127.0.0.1:${unusedHttpPort}/unused` } },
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
      const expectedSortedIds = [...checks].map((c) => c.id).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      const originalBusiness: BusinessConfig = { name: `gen-${trial}`, mode, checks };
      const permutedBusiness: BusinessConfig = { name: `gen-${trial}`, mode, checks: permutedChecks };

      const touchedLabels = new Set<string>();
      const runner = makeLaunchdRunner(stateMap, (label) => touchedLabels.add(label));

      const [r1, r2] = await Promise.all([
        diagnoseBusiness(originalBusiness, targets, { observation: { platform: "darwin", commandRunner: runner } }),
        diagnoseBusiness(permutedBusiness, targets, { observation: { platform: "darwin", commandRunner: runner } }),
      ]);

      const context = JSON.stringify({ seed: PROPERTY_SEED, trial, mode, checks: permutedChecks });

      // 1. Permutation invariance on verdict and exact independent expected sorted ID order.
      assert.equal(r1.verdict, r2.verdict, `verdict changed under permutation: ${context}`);
      assert.deepEqual(r1.checks.map((c) => c.id), expectedSortedIds, `r1 order mismatch: ${context}`);
      assert.deepEqual(r2.checks.map((c) => c.id), expectedSortedIds, `r2 order mismatch: ${context}`);

      // 2. Matches independent oracle.
      const expectedAll = checks.map((c) => expectedLaunchdTestVerdict(stateMap.get(c.target)!, c.test as "launchd-loaded" | "launchd-running"));
      assert.equal(r1.verdict, oracleVerdict(mode, expectedAll), `oracle mismatch: ${context}`);

      // 3. Scope isolation: unused launchd & unused local HTTP targets are never probed.
      assert.equal(touchedLabels.has("com.example.unused"), false, `out-of-scope launchd probed: ${context}`);
      assert.equal(unusedHttpHits, 0, `out-of-scope HTTP target probed: ${context}`);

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
  } finally {
    await new Promise<void>((r) => unusedHttpServer.close(() => r()));
  }
});

test("sequential and concurrent runs on same business with distinct states stay isolated", async () => {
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

  // Concurrent runs on identical business/targets with opposite states and staggered delays.
  const slowHealthyRunner = async (): Promise<CommandProbeRunResult> => {
    await new Promise((r) => setTimeout(r, 25));
    return { exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false };
  };
  const fastUnhealthyRunner = async (): Promise<CommandProbeRunResult> => {
    await new Promise((r) => setTimeout(r, 5));
    return { exitCode: 0, signal: null, stdout: "  state = not running\n", stderr: "", timedOut: false, aborted: false };
  };

  const [concurrentHealthy, concurrentUnhealthy] = await Promise.all([
    diagnoseBusiness(business, targets, { observation: { platform: "darwin", commandRunner: slowHealthyRunner } }),
    diagnoseBusiness(business, targets, { observation: { platform: "darwin", commandRunner: fastUnhealthyRunner } }),
  ]);
  assert.equal(concurrentHealthy.verdict, "healthy");
  assert.equal(concurrentUnhealthy.verdict, "unhealthy");
  assert.notEqual(concurrentHealthy.checks[0]?.evidenceId, concurrentUnhealthy.checks[0]?.evidenceId);

  // Sequential transition on same config reflects updated state.
  let phase: "healthy" | "indeterminate" = "healthy";
  const seqRunner = async (): Promise<CommandProbeRunResult> => (
    phase === "healthy"
      ? { exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false }
      : { exitCode: 0, signal: null, stdout: "  incomplete = true\n", stderr: "", timedOut: false, aborted: false }
  );
  const r1 = await diagnoseBusiness(business, targets, { observation: { platform: "darwin", commandRunner: seqRunner } });
  assert.equal(r1.verdict, "healthy");
  phase = "indeterminate";
  const r2 = await diagnoseBusiness(business, targets, { observation: { platform: "darwin", commandRunner: seqRunner } });
  assert.equal(r2.verdict, "indeterminate");
  assert.notEqual(r1.checks[0]?.evidenceId, r2.checks[0]?.evidenceId);
});

test("runtime rejects cross-target binding, mismatched evidenceKind, wrong returned fact kind, unknown capability, and repeat step", async () => {
  const readLaunchdA: BoundCapability<LaunchdEvidence | TcpEvidence> = {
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

  // 1. Cross-target fact binding (test target svc-b requires read:a owned by svc-a).
  let crossInvoked = false;
  const crossTargetTest: BoundCapability<LaunchdEvidence | TcpEvidence> = {
    id: "test:cross",
    target: "svc-b",
    kind: "test",
    evidenceKind: "launchd",
    requires: "read:a",
    question: "cross target",
    run: () => {
      crossInvoked = true;
      return { evidenceId: "ev-a", verdict: "healthy", ok: true, latencyMs: 1, at: new Date().toISOString() };
    },
  };
  const crossReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:cross"] },
    [readLaunchdA, crossTargetTest],
    ({ evidence }) => evidence.length === 0 ? { id: "read:a", reason: "read" } : { id: "test:cross", reason: "test" },
  );
  assert.equal(crossReport.stopReason, "no-progress");
  assert.equal(crossReport.verdict, "indeterminate");
  assert.equal(crossInvoked, false);

  // 2. Same target, mismatched evidenceKind (read produces tcp, test expects launchd).
  let wrongKindInvoked = false;
  const readTcpA: BoundCapability<LaunchdEvidence | TcpEvidence> = {
    id: "read:tcp-a",
    target: "svc-a",
    kind: "read",
    evidenceKind: "tcp",
    question: "read tcp a",
    timeoutMs: 1000,
    run: async () => ({
      id: "ev-tcp-a",
      kind: "tcp",
      target: "127.0.0.1:8080",
      observer: "local",
      at: new Date().toISOString(),
      latencyMs: 1,
      outcome: "connected",
    }),
  };
  const testLaunchdOnTcp: BoundCapability<LaunchdEvidence | TcpEvidence> = {
    id: "test:wrong-kind",
    target: "svc-a",
    kind: "test",
    evidenceKind: "launchd",
    requires: "read:tcp-a",
    question: "wrong kind",
    run: () => {
      wrongKindInvoked = true;
      return { evidenceId: "ev-tcp-a", verdict: "healthy", ok: true, latencyMs: 1, at: new Date().toISOString() };
    },
  };
  const wrongKindReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:wrong-kind"] },
    [readTcpA, testLaunchdOnTcp],
    ({ evidence }) => evidence.length === 0 ? { id: "read:tcp-a", reason: "read" } : { id: "test:wrong-kind", reason: "test" },
  );
  assert.equal(wrongKindReport.stopReason, "no-progress");
  assert.equal(wrongKindReport.verdict, "indeterminate");
  assert.equal(wrongKindInvoked, false);

  // 3. Read declares evidenceKind "launchd" but returns a fact with kind "tcp".
  const lyingRead: BoundCapability<LaunchdEvidence | TcpEvidence> = {
    id: "read:lying",
    target: "svc-a",
    kind: "read",
    evidenceKind: "launchd",
    question: "lying read",
    timeoutMs: 1000,
    run: async () => ({
      id: "ev-lie",
      kind: "tcp",
      target: "127.0.0.1:8080",
      observer: "local",
      at: new Date().toISOString(),
      latencyMs: 1,
      outcome: "connected",
    }),
  };
  const lyingReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:ok"] },
    [lyingRead, { ...crossTargetTest, id: "test:ok", target: "svc-a", requires: "read:lying" }],
    () => ({ id: "read:lying", reason: "read" }),
  );
  assert.equal(lyingReport.stopReason, "no-progress");
  assert.equal(lyingReport.verdict, "indeterminate");
  assert.equal(lyingReport.steps[0]?.outcome, "failed");

  // 4. Unknown capability ID requested by policy.
  const unknownCapReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:ok"] },
    [readLaunchdA, { ...crossTargetTest, id: "test:ok", target: "svc-a" }],
    () => ({ id: "read:undeclared", reason: "try undeclared" }),
  );
  assert.equal(unknownCapReport.stopReason, "no-capability");
  assert.equal(unknownCapReport.verdict, "indeterminate");

  // 5. Re-invoking an already completed step triggers no-progress.
  const repeatReport = await runDiagnosis(
    { target: "biz", mode: "all", testIds: ["test:ok"] },
    [readLaunchdA, { ...crossTargetTest, id: "test:ok", target: "svc-a" }],
    () => ({ id: "read:a", reason: "repeat same read" }),
  );
  assert.equal(repeatReport.stopReason, "no-progress");
  assert.equal(repeatReport.verdict, "indeterminate");
});

test("budget limits, mid-run timeout, cancellation preserve partial evidence and prevent further I/O", async () => {
  const targets: TargetConfig[] = [
    { name: "svc-a", probe: { kind: "launchd", label: "svc-a" } },
    { name: "svc-b", probe: { kind: "launchd", label: "svc-b" } },
    { name: "svc-c", probe: { kind: "launchd", label: "svc-c" } },
  ];
  const business: BusinessConfig = {
    name: "budget-biz",
    mode: "all",
    checks: [
      { id: "a", target: "svc-a", test: "launchd-running" },
      { id: "b", target: "svc-b", test: "launchd-running" },
      { id: "c", target: "svc-c", test: "launchd-running" },
    ],
  };

  // 1. maxSteps: 0 stops immediately without any I/O or healthy verdict.
  const touchedZero = new Set<string>();
  const zeroStep = await diagnoseBusiness(business, targets, {
    maxSteps: 0,
    observation: {
      platform: "darwin",
      commandRunner: makeLaunchdRunner(new Map([["svc-a", "running"]]), (l) => touchedZero.add(l)),
    },
  });
  assert.equal(zeroStep.stopReason, "step-limit");
  assert.equal(zeroStep.verdict, "indeterminate");
  assert.equal(zeroStep.steps.length, 0);
  assert.equal(touchedZero.size, 0);

  // 2. maxSteps: 2 completes check a, preserves its evidenceId, leaves b/c not-evaluated with zero I/O on b/c.
  const touchedPartial = new Set<string>();
  const partialStep = await diagnoseBusiness(business, targets, {
    maxSteps: 2,
    observation: {
      platform: "darwin",
      commandRunner: makeLaunchdRunner(
        new Map([["svc-a", "running"], ["svc-b", "running"], ["svc-c", "running"]]),
        (l) => touchedPartial.add(l),
      ),
    },
  });
  assert.equal(partialStep.stopReason, "step-limit");
  assert.equal(partialStep.verdict, "indeterminate");
  assert.equal(partialStep.checks[0]!.verdict, "healthy");
  assert.ok(partialStep.checks[0]!.evidenceId);
  assert.equal(partialStep.checks[1]!.verdict, "not-evaluated");
  assert.equal(partialStep.checks[1]!.evidenceId, undefined);
  assert.equal(partialStep.checks[2]!.verdict, "not-evaluated");
  assert.deepEqual([...touchedPartial], ["svc-a"]);

  // 3. Mid-run timeout after check a completes and while svc-b Read is in-flight: preserves a's evidence, zero I/O on c.
  const touchedTimeout = new Set<string>();
  const midTimeout = await diagnoseBusiness(business, targets, {
    timeoutMs: 150,
    observation: {
      platform: "darwin",
      commandRunner: async (argv, opts) => {
        const label = (argv[2] ?? "").split("/").at(-1) ?? "";
        touchedTimeout.add(label);
        if (label === "svc-a") {
          return { exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false };
        }
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({
            exitCode: 0, signal: null, stdout: "  state = running\n", stderr: "", timedOut: false, aborted: false,
          }), 1500);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve({ exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, aborted: true });
          }, { once: true });
        });
      },
    },
  });
  assert.equal(midTimeout.stopReason, "timeout");
  assert.equal(midTimeout.verdict, "indeterminate");
  assert.equal(midTimeout.checks[0]!.verdict, "healthy");
  assert.ok(midTimeout.checks[0]!.evidenceId);
  assert.equal(midTimeout.checks[1]!.verdict, "not-evaluated");
  assert.equal(midTimeout.checks[1]!.evidenceId, undefined);
  assert.equal(midTimeout.checks[2]!.verdict, "not-evaluated");
  assert.equal(touchedTimeout.has("svc-c"), false);
  assert.equal(midTimeout.steps.at(-1)?.id, "read:svc-b");
  assert.equal(midTimeout.steps.at(-1)?.outcome, "interrupted");

  // 4. Pre-aborted signal.
  const ac = new AbortController();
  ac.abort();
  const cancelledReport = await diagnoseBusiness(business, targets, { signal: ac.signal });
  assert.equal(cancelledReport.stopReason, "cancelled");
  assert.equal(cancelledReport.verdict, "indeterminate");
  assert.equal(cancelledReport.steps.length, 0);

  // 5. Invalid diagnosisLimits arguments.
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
