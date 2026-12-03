import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { diagnoseLocalTarget } from "../src/diagnostics/local.ts";
import { runDiagnosis } from "../src/diagnostics/runtime.ts";
import type { BoundCapability, Decide, Decision } from "../src/diagnostics/runtime.ts";
import type { TargetConfig, TcpEvidence } from "../src/types.ts";

test("launchd diagnosis uses one Read for loading and running assessments", async () => {
  const target = {
    name: "service", probe: { kind: "launchd", domain: "system", label: "com.test.b2-fixture" },
  } as const satisfies TargetConfig;
  const cases = [
    { state: "running", exitCode: 0, running: "healthy" },
    { state: "waiting", exitCode: 0, running: "unhealthy", loaded: "healthy" },
    { state: "", exitCode: 0, running: "indeterminate", loaded: "healthy" },
    { state: "", exitCode: 113, stderr: "Could not find service", running: "unhealthy", loaded: "unhealthy" },
    { state: "", exitCode: 1, running: "indeterminate", loaded: "indeterminate" },
    { state: "waiting", exitCode: 0, loadOnly: true, loaded: "healthy" },
  ] as const;
  for (const sample of cases) {
    const loadOnly = "loadOnly" in sample;
    const config: TargetConfig = { ...target, probe: { ...target.probe, requireRunning: !loadOnly } };
    let reads = 0;
    const report = await diagnoseLocalTarget(config, [config], { launchd: {
      platform: "darwin",
      commandRunner: async (argv, options) => {
        reads++;
        assert.deepEqual(argv, ["launchctl", "print", "system/com.test.b2-fixture"]);
        assert.ok(options.signal);
        return {
          exitCode: sample.exitCode, signal: null, timedOut: false, aborted: false,
          stdout: sample.state ? `state = ${sample.state}\nfixture-only-value` : "",
          stderr: "stderr" in sample ? sample.stderr : "fixture-only-value",
        };
      },
    } });
    assert.equal(reads, 1, JSON.stringify(sample));
    const assessments = report.steps.slice(1).map(({ id, verdict }) => [id, verdict]);
    const expected = "running" in sample ? [["launchd-running", sample.running]] : [];
    if ("loaded" in sample) expected.push(["launchd-loaded", sample.loaded]);
    assert.deepEqual(assessments, expected);
    assert.equal(report.verdict, "running" in sample ? sample.running : sample.loaded);
    assert.ok(report.steps[0]?.evidenceId);
    assert.equal(new Set(report.steps.map(({ evidenceId }) => evidenceId)).size, 1);
    assert.doesNotMatch(JSON.stringify(report), /com\.test\.b2-fixture|fixture-only-value/);
  }
});

function fixture() {
  const calls: string[] = [];
  const fact: TcpEvidence = {
    id: "fact-id", target: "private-endpoint", kind: "tcp", observer: "local",
    at: new Date().toISOString(), latencyMs: 1, outcome: "connected",
  };
  const read: BoundCapability<TcpEvidence> = {
    id: "read", target: "service", question: "Read?", kind: "read", evidenceKind: "tcp", timeoutMs: 500,
    async run() {
      calls.push("read");
      return fact;
    },
  };
  const assess: BoundCapability<TcpEvidence> = {
    id: "goal-test", target: "service", question: "Connected?", kind: "test", evidenceKind: "tcp", requires: read.id,
    run(evidence) {
      calls.push("test");
      assert.equal(evidence, fact);
      return { evidenceId: evidence.id, ok: true, verdict: "healthy", at: evidence.at, latencyMs: evidence.latencyMs };
    },
  };
  return { calls, read, assess, goal: { target: "service", testId: assess.id } };
}

test("the same diagnostic bindings can run different Logic strategies", async () => {
  const { calls, read, assess, goal } = fixture();
  const run = (decide: Decide) => runDiagnosis(goal, [read, assess], decide);
  const stopped = await run(() => ({ stop: "evidence-not-needed" }));
  assert.equal(stopped.stopReason, "evidence-not-needed");
  assert.deepEqual(calls, []);
  const completed = await run(({ goal: currentGoal, capabilities, evidence }) => {
    assert.deepEqual(currentGoal, goal);
    assert.ok(capabilities.every((capability) => !("run" in capability)));
    assert.doesNotMatch(JSON.stringify(evidence), /private-endpoint/);
    if (evidence.length === 0) return { id: read.id, reason: "collect" };
    if (evidence.length === 1) return { id: assess.id, reason: "assess" };
    return { stop: "done" };
  });
  assert.deepEqual(calls, ["read", "test"]);
  assert.equal(completed.verdict, "healthy");
});

test("the executor rejects unknown, repeated, and mismatched capability requests", async () => {
  const { calls, read, assess, goal } = fixture();
  const unknown = await runDiagnosis(goal, [read, assess], () => ({ id: "unknown", reason: "test" }));
  assert.equal(unknown.stopReason, "no-capability");
  const missing = await runDiagnosis(goal, [read, assess], () => ({ id: assess.id, reason: "test" }));
  assert.equal(missing.stopReason, "no-progress");
  assert.deepEqual(calls, []);

  const repeated = await runDiagnosis(goal, [read, assess], () => ({ id: read.id, reason: "test" }));
  assert.equal(repeated.stopReason, "no-progress");
  const mismatched = await runDiagnosis(goal, [{ ...read, target: "other" }, assess], ({ evidence }) =>
    ({ id: evidence.length === 0 ? read.id : assess.id, reason: "test" }));
  assert.equal(mismatched.stopReason, "no-progress");
  assert.deepEqual(calls, ["read", "read"]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const reason of ["cancelled", "timeout"] as const) {
  test(`a late async decision cannot dispatch after ${reason}`, { timeout: 5000 }, async () => {
    const { calls, read, assess, goal } = fixture();
    const started = deferred<AbortSignal>();
    const late = deferred<Decision>();
    const controller = new AbortController();
    const extraRead = { ...read, id: "extra-read" };
    const running = runDiagnosis(goal, [read, assess, extraRead], ({ evidence }, signal) => {
      if (evidence.length === 0) return { id: read.id, reason: "collect" };
      if (evidence.length === 1) return { id: assess.id, reason: "assess" };
      started.resolve(signal);
      return late.promise;
    }, { signal: controller.signal, timeoutMs: reason === "timeout" ? 250 : 3000 });
    const signal = await started.promise;
    if (reason === "cancelled") controller.abort();
    const report = await running;
    assert.ok(signal.aborted);
    assert.equal(report.stopReason, reason);
    assert.equal(report.verdict, "healthy");
    assert.deepEqual(report.steps.map(({ id }) => id), [read.id, assess.id]);
    late.resolve({ id: extraRead.id, reason: "late" });
    await setImmediate();
    assert.deepEqual(calls, ["read", "test"]);
  });
}
