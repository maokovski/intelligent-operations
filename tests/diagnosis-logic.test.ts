import assert from "node:assert/strict";
import test from "node:test";
import { runDiagnosis, type DiagnosisChooser, type DiagnosisVerdict } from "../src/diagnostics/logic.ts";

function fixedCheck(id: string, verdict: DiagnosisVerdict) {
  return { id, read: async () => verdict, test: () => verdict };
}

test("runtime diagnosis chooses a different next read from a newly observed result", async () => {
  for (const listener of ["healthy", "unhealthy"] as const) {
    const calls: string[] = [];
    const checks = [
      fixedCheck("remote", "unhealthy"),
      fixedCheck("listener", listener),
      fixedCheck("route", "healthy"),
      fixedCheck("process", "unhealthy"),
    ].map((check) => ({
      ...check,
      read: async () => {
        calls.push(check.id);
        return check.read();
      },
    }));
    const report = await runDiagnosis({
      checks,
      goal: "remote",
      start: "remote",
      rules: [
        { when: { remote: "unhealthy" }, next: "listener" },
        { when: { listener: "healthy" }, next: "route" },
        { when: { listener: "unhealthy" }, next: "process" },
        { when: { process: "unhealthy" }, next: "listener" },
      ],
      choose: async () => null,
    });
    assert.deepEqual(calls, ["remote", "listener", listener === "healthy" ? "route" : "process"]);
    assert.equal(report.stopReason, "chooser-stopped");
    assert.equal(report.verdict, "unhealthy");
    const [last] = report.observations.slice(-1);
    assert.equal(last?.selectedBy, "rule");
    assert.equal(last?.selectedBy === "rule" && last.ruleIndex, listener === "healthy" ? 1 : 2);
    assert.ok(report.observations.every(({ observedAt }) => Number.isFinite(Date.parse(observedAt))));
  }
});

test("an unobserved check cannot satisfy a rule for indeterminate evidence", async () => {
  const report = await runDiagnosis({
    checks: [fixedCheck("observation", "indeterminate"), fixedCheck("goal", "healthy")],
    goal: "goal",
    start: "observation",
    rules: [{ when: { goal: "indeterminate" }, next: "goal" }],
  });
  assert.equal(report.stopReason, "no-next-check");
  assert.equal(report.verdict, "indeterminate");
  assert.deepEqual(report.observations.map(({ id, verdict }) => ({ id, verdict })),
    [{ id: "observation", verdict: "indeterminate" }]);
});

test("only the registered goal can establish success and the chooser gets a bounded projection", async () => {
  const privateEvidence = { token: "secret fixture token" };
  const report = await runDiagnosis({
    checks: [
      {
        id: "start", read: async () => privateEvidence,
        test: (value) => value === privateEvidence ? "healthy" : "indeterminate",
      },
      fixedCheck("goal", "healthy"),
      { ...fixedCheck("unused", "healthy"), read: async () => assert.fail("unexpected call") },
    ],
    start: "start",
    goal: "goal",
    choose: async (input, signal) => {
      assert.equal(signal.aborted, false);
      assert.deepEqual(input, {
        observations: [{ id: "start", verdict: "healthy" }],
        candidates: ["goal", "unused"],
      });
      return "goal";
    },
  });
  assert.equal(report.stopReason, "goal-healthy");
  assert.equal(report.verdict, "healthy");
  assert.deepEqual(report.observations.map(({ id, selectedBy }) => ({ id, selectedBy })),
    [{ id: "start", selectedBy: "start" }, { id: "goal", selectedBy: "model" }]);
  assert.doesNotMatch(JSON.stringify(report), /secret fixture token/);
});

test("invalid selections and unavailable models leave observed evidence intact", async () => {
  const checks = [fixedCheck("goal", "unhealthy"), fixedCheck("another", "healthy")];
  const badChoosers: [DiagnosisChooser, string][] = [
    [async () => "not-registered", "invalid-choice"],
    [async () => "goal", "invalid-choice"],
    [async (input) => {
      (input.candidates as string[]).push("not-registered");
      return "not-registered";
    }, "invalid-choice"],
    [async () => { throw new Error("private failure"); }, "chooser-failed"],
    [async () => null, "chooser-stopped"],
  ];
  for (const [choose, stopReason] of badChoosers) {
    const report = await runDiagnosis({ checks, start: "goal", goal: "goal", choose });
    assert.equal(report.stopReason, stopReason);
    assert.equal(report.verdict, "unhealthy");
    assert.equal(report.observations.length, 1);
    assert.doesNotMatch(JSON.stringify(report), /private failure/);
  }
});

test("read and test failures contribute indeterminate evidence without exposing errors", async () => {
  const report = await runDiagnosis({
    checks: [
      {
        ...fixedCheck("source", "healthy"),
        read: async () => { throw new Error("private read detail"); },
      },
      {
        ...fixedCheck("goal", "healthy"),
        test: () => { throw new Error("private test detail"); },
      },
    ],
    start: "source",
    goal: "goal",
    rules: [{ when: { source: "indeterminate" }, next: "goal" }],
  });
  assert.equal(report.verdict, "indeterminate");
  assert.equal(report.stopReason, "no-next-check");
  assert.deepEqual(report.observations.map(({ verdict, issue }) => [verdict, issue]),
    [["indeterminate", "read-failed"], ["indeterminate", "test-failed"]]);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("bounds steps, time, and cancellation for the read and the chooser", async () => {
  const forbidden = () => assert.fail("step should not run");
  const checks = [
    fixedCheck("goal", "unhealthy"),
    { ...fixedCheck("other", "healthy"), read: async () => forbidden() },
  ];
  const options = { checks, start: "goal", goal: "goal" };
  const spent = await runDiagnosis({ ...options, maxSteps: 1, choose: async () => forbidden() });
  assert.equal(spent.stopReason, "step-limit");
  assert.equal(spent.observations.length, 1);

  const readTimeout = await runDiagnosis({
    ...options, timeoutMs: 20,
    checks: [{ ...checks[0]!, read: () => new Promise(() => {}) }, checks[1]!],
  });
  assert.equal(readTimeout.stopReason, "timeout");
  assert.deepEqual(readTimeout.observations, []);
  const chooserTimeout = await runDiagnosis({
    ...options, timeoutMs: 20, choose: () => new Promise(() => {}),
  });
  assert.equal(chooserTimeout.stopReason, "timeout");
  assert.equal(chooserTimeout.verdict, "unhealthy");

  const controller = new AbortController();
  const cancelled = await runDiagnosis({
    ...options, signal: controller.signal,
    choose: (_input, signal) => {
      controller.abort();
      assert.equal(signal.aborted, true);
      return new Promise(() => {});
    },
  });
  assert.equal(cancelled.stopReason, "cancelled");
  assert.equal(cancelled.observations.length, 1);
  assert.equal((await runDiagnosis({ ...options, signal: controller.signal })).observations.length, 0);
});

test("invalid registrations are rejected before the initial read", async () => {
  const check = { ...fixedCheck("valid", "healthy"), read: async () => assert.fail("unexpected read") };
  const options = { checks: [check], start: "valid", goal: "valid" };
  await assert.rejects(runDiagnosis({ ...options, checks: [check, check] }), /duplicate diagnosis check/);
  await assert.rejects(runDiagnosis({ ...options, start: "other" }), /Unknown start or goal/);
  await assert.rejects(runDiagnosis({
    ...options, rules: [{ when: { missing: "indeterminate" }, next: "valid" }],
  }), /Invalid diagnosis rule/);
  await assert.rejects(runDiagnosis({ ...options, maxSteps: 0 }), /Invalid diagnosis budget/);
});

test("verified source metadata retains its sampling time and stays out of the chooser input", async () => {
  const source = {
    requestId: "case.1", observerId: "peer_1", checkId: "goal", targetId: "service-a",
    observedAt: Date.now() - 10_000, signature: "private-signature",
  };
  const { signature: _signature, ...expectedSource } = source;
  const report = await runDiagnosis({
    checks: [
      { ...fixedCheck("goal", "unhealthy"), test: () => ({ verdict: "unhealthy", source }) },
      fixedCheck("next", "healthy"),
    ],
    start: "goal",
    goal: "goal",
    choose: async (input) => {
      assert.deepEqual(input, {
        observations: [{ id: "goal", verdict: "unhealthy" }],
        candidates: ["next"],
      });
      return "next";
    },
  });
  const first = report.observations[0]!;
  assert.deepEqual(first.source, expectedSource);
  assert.ok(Date.parse(first.observedAt) > first.source!.observedAt);
  assert.doesNotMatch(JSON.stringify(report), /private-signature/);

  for (const invalid of [
    { ...source, checkId: "other" },
    { ...source, observedAt: Number.NaN },
    { ...source, observedAt: Date.now() + 60_000 },
    { ...source, observerId: "bad/observer" },
  ]) {
    const rejected = await runDiagnosis({
      checks: [{ ...fixedCheck("goal", "healthy"), test: () => ({ verdict: "healthy", source: invalid }) }],
      start: "goal",
      goal: "goal",
    });
    assert.equal(rejected.verdict, "indeterminate");
    assert.equal(rejected.observations[0]?.issue, "test-failed");
    assert.equal(rejected.observations[0]?.source, undefined);
  }
});
