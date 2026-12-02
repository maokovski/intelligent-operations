import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateDiagnosisRecovery, type DiagnosisRecoveryRule } from "../src/diagnostics/recovery.ts";
import { loadTargetState } from "../src/supervisor/state.ts";
import type { Config, ProbeVerdict } from "../src/types.ts";

const requestId = "fixture-request";

const rule: DiagnosisRecoveryRule = {
  target: "fixture",
  when: {
    "service-path": { verdict: "unhealthy", observerId: "peer", targetId: "fixture" },
    "host-path": { verdict: "healthy", observerId: "local", targetId: "host" },
  },
};

function report(serviceVerdict: ProbeVerdict = "unhealthy", at = Date.now()) {
  const source = (observerId: string, checkId: string, targetId: string) =>
    ({ requestId, observerId, checkId, targetId, observedAt: at });
  return {
    verdict: serviceVerdict,
    stopReason: "no-next-check",
    observations: [
      { id: "service-path", verdict: serviceVerdict, observedAt: new Date().toISOString(),
        source: source("peer", "service-path", "fixture") },
      { id: "host-path", verdict: "healthy" as const, observedAt: new Date().toISOString(),
        source: source("local", "host-path", "host") },
    ],
  };
}

test("diagnosis does not hand off on unknown, cancelled, stale, missing or conflicting evidence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-diagnosis-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  const config = { targets: [] };
  const assertStopped = async (input: ReturnType<typeof report>, reason: string) => {
    assert.deepEqual(await evaluateDiagnosisRecovery(config, [rule], input, { requestId, stateDir }), { status: "stopped", reason });
  };
  await assertStopped(report("indeterminate"), "diagnosis-incomplete");
  await assertStopped({ ...report(), stopReason: "chooser-stopped" }, "diagnosis-incomplete");
  await assertStopped(report("unhealthy", Date.now() - 60_000), "no-applicable-rule");
  await assertStopped(report("unhealthy", Date.now() + 60_000), "no-applicable-rule");
  const strictRule: DiagnosisRecoveryRule = {
    ...rule,
    when: { ...rule.when, "service-path": { ...rule.when["service-path"]!, maxAgeMs: 5_000 } },
  };
  assert.deepEqual(await evaluateDiagnosisRecovery(config, [strictRule], report("unhealthy", Date.now() - 6_000),
    { requestId, stateDir }), { status: "stopped", reason: "no-applicable-rule" });
  const samples = report();
  await assertStopped({ ...samples, observations: samples.observations.slice(0, 1) }, "no-applicable-rule");
  await assertStopped({ ...samples, observations: [...samples.observations, samples.observations[0]!] }, "diagnosis-incomplete");
  const [peer, ...other] = samples.observations;
  for (const source of [
    { ...peer!.source, requestId: "another-request" },
    { ...peer!.source, targetId: "another-target" },
    { ...peer!.source, observerId: "another-observer" },
    { ...peer!.source, checkId: "another-check" },
  ]) {
    await assertStopped({ ...samples, observations: [{ ...peer!, source }, ...other] }, "no-applicable-rule");
  }
  const abort = new AbortController();
  abort.abort();
  assert.deepEqual(await evaluateDiagnosisRecovery(config, [rule], report(), { requestId, stateDir, signal: abort.signal }),
    { status: "stopped", reason: "cancelled" });
  assert.equal(existsSync(stateDir), false);
});

test("recovery handoff honors observe authorization and cannot bypass a new healthy probe", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-diagnosis-authority-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "acted");
  const stateDir = join(dir, "state");
  const server = createServer((_request, response) => response.writeHead(200).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const config: Config = { targets: [{
    name: "fixture",
    probe: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["--eval", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker],
    },
    policy: { handler: "observe" },
  }] };
  assert.deepEqual(await evaluateDiagnosisRecovery(config, [rule], report(), { requestId, stateDir }),
    { status: "stopped", reason: "target-not-authorized" });
  assert.equal(existsSync(stateDir), false);

  config.targets[0]!.policy = { handler: "deterministic" };
  const outcome = await evaluateDiagnosisRecovery(config, [rule], report(), { requestId, stateDir });
  assert.equal(outcome.status, "evaluated");
  if (outcome.status !== "evaluated") return;
  assert.equal(outcome.outcome, "healthy");
  assert.equal(outcome.action, "none");
  assert.equal(existsSync(marker), false);
});

test("failed fresh probe runs at most one configured write, with outcome determined by separate verification", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-diagnosis-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "acted");
  const stateDir = join(dir, "state");
  const requests: string[] = [];
  let ready = true;
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push(path);
    response.writeHead(path === "/ready" && ready && existsSync(marker) ? 200 : 503).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: Config = { targets: [{
    name: "fixture",
    probe: { url: base + "/live" },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["--eval", "require('node:fs').appendFileSync(process.argv[1], 'one\\n')", marker],
    },
    guardrails: { confirmFailures: 1, maxAttempts: 1 },
    verification: { attempts: 1, probe: { url: base + "/ready" } },
  }] };
  const result = await evaluateDiagnosisRecovery(config, [rule, rule], report(), { requestId, stateDir });
  assert.equal(result.status, "evaluated");
  if (result.status !== "evaluated") return;
  assert.equal(result.outcome, "recovered");
  assert.equal(result.action, "completed");
  assert.equal(result.verification, "passed");
  assert.deepEqual(requests, ["/live", "/ready"]);
  assert.equal(await readFile(marker, "utf8"), "one\n");

  const blocked = await evaluateDiagnosisRecovery(config, [rule], report(), { requestId, stateDir });
  assert.equal(blocked.status, "evaluated");
  if (blocked.status !== "evaluated") return;
  assert.equal(blocked.action, "none");
  assert.equal(await readFile(marker, "utf8"), "one\n");

  ready = false;
  const failedDir = join(dir, "failed-state");
  const failed = await evaluateDiagnosisRecovery(config, [rule], report(), { requestId, stateDir: failedDir });
  assert.equal(failed.status, "evaluated");
  if (failed.status !== "evaluated") return;
  assert.equal(failed.action, "completed");
  assert.equal(failed.outcome, "escalated");
  assert.equal(failed.verification, "failed");
  assert.ok((await loadTargetState("fixture", failedDir)).openIncidentId);
});
