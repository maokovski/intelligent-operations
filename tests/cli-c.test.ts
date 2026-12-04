import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendIncident } from "../src/incidents/store.ts";
import { describeRegisteredTools } from "../src/tools/registry.ts";
import type { Config, IncidentRecord } from "../src/types.ts";
import { waitFor } from "./helpers.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tty = ["--import", "data:text/javascript,Object.defineProperty(process.stdout,'isTTY',{value:true})"];
const modes = [
  { flags: [], terminal: false, human: false, legacy: true },
  { flags: ["--json"], terminal: true, human: false, legacy: false },
  { flags: ["--human"], terminal: false, human: true, legacy: false },
  { flags: [], terminal: true, human: true, legacy: false },
];

async function workspace(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "ioa-cli-c-"));
  const stateDir = join(cwd, "state");
  const configPath = join(cwd, "targets.json");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(https?_proxy|all_proxy|node_use_env_proxy|node_options)$/i.test(key)));
  env.IOA_STATE_DIR = stateDir;
  t.after(() => rm(cwd, { recursive: true, force: true }));
  async function run(args: string[], terminal = false) {
    try {
      const { stdout, stderr } = await exec(process.execPath, [...(terminal ? tty : []), cli, ...args], { cwd, env, timeout: 8000 });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: string; stderr?: string };
      if (typeof failure.code !== "number") throw error;
      return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  }
  return { cwd, configPath, stateDir, env, run };
}

async function service(t: TestContext, status: () => number = () => 200) {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(status()).end('{"ok":true}');
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}/health?token=fixture-private-query`, requests: () => requests };
}

test("finite commands choose output independently of execution and preserve default machine output", async (t) => {
  const { run, configPath } = await workspace(t);
  const http = await service(t);
  await writeFile(configPath, JSON.stringify({ targets: [{ name: "app", probe: { url: http.url } }] }));
  const config = ["-c", configPath];
  const target = [...config, "-t", "app"];
  const commands = [
    { args: ["list", ...config], human: /Targets[\s\S]*app[\s\S]*Businesses/, key: "targets", calls: 0 },
    { args: ["status", ...config], human: /Health:/, key: "targets", calls: 0 },
    { args: ["status", "--runtime"], human: /Watch:/, key: "watchers", calls: 0 },
    { args: ["incidents", "--limit", "10"], human: /raw incident records/, key: "incidents", calls: 0 },
    { args: ["validate", ...config, "--probe"], human: /Preflight passed/, key: "probesOk", calls: 1 },
    { args: ["probe", ...target], human: /Probe: healthy/, key: "ok", calls: 1 },
    { args: ["diagnose", ...target], human: /Diagnosis: healthy[\s\S]*Read[\s\S]*Test/, key: "verdict", calls: 1 },
    { args: ["handle", ...target], human: /app  Healthy/, key: "outcome", calls: 1 },
    { args: ["pause", ...target, "--ttl", "5m"], human: /Maintenance: paused/, key: "pausedUntil", calls: 0 },
    { args: ["resume", ...target], human: /Maintenance: (resumed|not_paused)/, key: "status", calls: 0 },
    { args: ["tools"], human: /Read[\s\S]*Test[\s\S]*Write \(requires authorization\)/, key: "write", calls: 0 },
  ];
  for (const command of commands) {
    const before = http.requests();
    const conflict = await run([...command.args, "--human", "--json"]);
    assert.equal(conflict.code, 2, conflict.stderr);
    assert.match(conflict.stderr, /--human and --json cannot be used together/);
    assert.equal(conflict.stdout, "");
    assert.equal(http.requests(), before);
    for (const mode of modes) {
      const beforeMode = http.requests();
      const result = await run([...command.args, ...mode.flags], mode.terminal);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(http.requests() - beforeMode, command.calls, command.args[0]);
      if (mode.human) {
        assert.match(result.stdout, command.human);
        assert.doesNotMatch(result.stdout, /fixture-private-query/);
      } else if (mode.legacy && command.args[0] === "list") {
        assert.equal(result.stdout, `app\t${http.url}\tread-only\n`);
      } else {
        assert.ok(Object.hasOwn(JSON.parse(result.stdout), command.key), command.args[0]);
      }
    }
  }
  const missingDeploy = await run(["deploy", "--human"]);
  assert.equal(missingDeploy.code, 2);
  assert.match(missingDeploy.stderr, /deploy requires --config/);
});

test("format selection preserves the action, independent verification, and unhealthy exit code", async (t) => {
  const { run, configPath, cwd } = await workspace(t);
  const marker = join(cwd, "actions");
  let probeStatus = 503;
  const http = await service(t, () => probeStatus);
  await writeFile(configPath, JSON.stringify({ targets: [{
    name: "app", probe: { url: http.url },
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'one\\n'); console.log('fixture-private-action-output')", marker],
    },
    verification: { attempts: 1 },
  }] }));
  const args = ["handle", "-c", configPath, "-t", "app"];
  for (const [index, mode] of modes.entries()) {
    const before = http.requests();
    const result = await run([...args, ...mode.flags], mode.terminal);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(http.requests() - before, 2);
    assert.equal(await readFile(marker, "utf8"), "one\n".repeat(index + 1));
    if (mode.human) {
      assert.match(result.stdout, /Escalated[\s\S]*Action: completed[\s\S]*Independent verification: unhealthy/);
      assert.doesNotMatch(result.stdout, /fixture-private-action-output|fixture-private-query/);
    } else {
      const record = JSON.parse(result.stdout);
      assert.equal(record.outcome, "escalated");
      assert.equal(record.evidence.action.ok, true);
      assert.equal(record.evidence.verification.ok, false);
    }
  }
  probeStatus = 200;
  assert.equal((await run([...args, "--human"])).code, 0);
  assert.equal(await readFile(marker, "utf8"), "one\n".repeat(modes.length));
});

test("incidents folds only adjacent repeat evidence in the returned window", async (t) => {
  const { run, stateDir } = await workspace(t);
  assert.match((await run(["incidents", "--human"])).stdout, /Returned 0 raw incident records/);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  const observation = (index: number, target = "dns", id = "incident-one", status = "timeout"): IncidentRecord => {
    const startedAt = new Date(Date.UTC(2025, 8, 1, 9, 12 + index)).toISOString();
    const error = status === "timeout" ? "Error: dns probe timed out after 3000ms" : status;
    return {
      id: `row-${index}`, startedAt, endedAt: startedAt, target, outcome: "stopped",
      evidence: {
        initialProbe: { kind: "dns", ok: false, indeterminate: true, latencyMs: 3000, at: startedAt, error },
        classification: { decision: "indeterminate", reason: error, openIncidentId: id, consecutiveFailures: 0, attemptsInWindow: 0 },
      },
    };
  };
  const actionRow = observation(12, "dns", "incident-two");
  actionRow.evidence.action = {
    ok: false, uncertain: true, exitCode: null, signal: null, stdout: "fixture-raw-secret", stderr: "",
    durationMs: 1, at: actionRow.startedAt,
  };
  const standalone = [
    observation(0), observation(1), observation(2), observation(3), observation(4, "dns", "incident-two"),
    observation(5, "dns", "incident-two", "Error: EAI_AGAIN"),
    observation(6, "dns", "incident-two"), observation(7, "other", "incident-two"),
    observation(8, "dns", "incident-two"),
    { ...observation(9, "dns", "incident-two"), evidence: { initialProbe: observation(9).evidence.initialProbe } },
    { ...observation(10, "dns", "incident-two"), outcome: "resolved_externally" as const,
      evidence: { resolvedIncidentId: "incident-two", reason: "fixture-raw-secret" } },
    { ...observation(11, "dns\x1b[31m"), evidence: { reason: "fixture-raw-secret" } },
    actionRow,
    observation(13, "dns", "incident-two"),
  ];
  for (const [index, record] of standalone.entries()) {
    const path = await appendIncident(record, stateDir);
    if (index === 2) await appendFile(path, "{truncated record\n");
  }
  const window = [...standalone].reverse().slice(0, 13);
  const exact = await run(["incidents", "--limit", "13", "--json"], true);
  assert.deepEqual(JSON.parse(exact.stdout).incidents, window);
  const human = await run(["incidents", "--limit", "13", "--human"]);
  assert.match(human.stdout, /Returned 13 raw incident records \(limit 13\)/);
  assert.deepEqual(human.stdout.match(/\d+ records ·/g), ["2 records ·"]);
  assert.match(human.stdout, /2 records ·[^\n]*\n  Probe: [^\n]*\n  Reason: Health could not be determined/);
  assert.match(human.stdout, /DNS timeout/);
  assert.match(human.stdout, /Resolved externally/);
  assert.match(human.stdout, /Action: outcome unknown/);
  assert.doesNotMatch(human.stdout, /\x1b|fixture-raw-secret/);
  const all = await run(["incidents"], true);
  assert.deepEqual(all.stdout.match(/\d+ records ·/g), ["3 records ·"]);
  assert.ok(all.stdout.includes(new Date(standalone[0]!.startedAt).toLocaleString()));
  assert.ok(all.stdout.includes(new Date(standalone[2]!.startedAt).toLocaleString()));
  const filtered = await run(["incidents", "--target", "other", "--json"]);
  assert.deepEqual(JSON.parse(filtered.stdout).incidents, [standalone[7]]);
  const json = await run(["incidents"]);
  assert.deepEqual(JSON.parse(json.stdout).incidents, [...standalone].reverse());
});

test("incidents keeps incomplete evidence separate and summarizes only safe stop reasons", async (t) => {
  const { run, stateDir } = await workspace(t);
  const at = "2025-09-01T09:12:00.000Z";
  const probe = { kind: "dns", ok: false, indeterminate: true, latencyMs: 3000, at,
    error: "Error: dns probe timed out after 3000ms" } as const;
  const classification = { decision: "indeterminate", reason: probe.error, consecutiveFailures: 0, attemptsInWindow: 0 } as const;
  const first: IncidentRecord = { target: "dns", id: "first", startedAt: at, endedAt: at, outcome: "stopped",
    evidence: { initialProbe: probe, classification } };
  const missingReason = { ...first.evidence, classification: { ...classification, reason: "" } };
  const invalidTime = { ...first.evidence, initialProbe: { ...probe, at: "invalid" } };
  const noProof = { initialProbe: { ...probe, error: "fixture-private-value" },
    classification: { ...classification, reason: "fixture-private-value" } };
  const records = [first.evidence, first.evidence, missingReason, missingReason,
    invalidTime, invalidTime, noProof, noProof,
    { reason: "target recovery already in progress" },
    { route: { route: "observe", severity: "low", priority: "P3", reason: "policy configured to observe only" } } as const,
    { route: { route: "escalate", severity: "medium", priority: "P2", reason: "no authorized recovery action" } } as const,
    { recoveryConfirmation: "indeterminate" } as const,
    { action: { notStarted: true, uncertain: false, ok: false, stdout: "fixture-private-value", stderr: "", durationMs: 1,
      at, exitCode: null, signal: null } } as const,
    { reason: "fixture-private-value" },
  ].map((evidence, index) => ({ ...first, id: `row-${index}`, evidence }));
  for (const record of records) await appendIncident(record, stateDir);
  const human = await run(["incidents", "--human", "--limit", "20"]);
  assert.equal(human.code, 0);
  assert.deepEqual(human.stdout.match(/\d+ records ·/g), ["2 records ·"]);
  for (const reason of ["Target locked by a recovery already in progress", "Observe-only policy", "No authorized recovery action",
    "Recovery prerequisites could not be confirmed", "Recovery action could not start", "Unknown"]) {
    assert.ok(human.stdout.includes(`Reason: ${reason}\n`));
  }
  assert.doesNotMatch(human.stdout, /fixture-private-value/);
  assert.deepEqual(JSON.parse((await run(["incidents", "--json"])).stdout).incidents, [...records].reverse());
});

test("discovery lists registry entries without config and distinguishes declared businesses from Watch coverage", async (t) => {
  const { run, cwd, configPath, stateDir, env } = await workspace(t);
  const tools = await run(["tools", "--json"]);
  assert.equal(tools.code, 0, tools.stderr);
  const catalog = JSON.parse(tools.stdout);
  assert.deepEqual(catalog, describeRegisteredTools());
  assert.ok(catalog.test.every(({ requires }: { requires: string }) =>
    catalog.read.some(({ id }: { id: string }) => id === requires)));
  assert.ok(catalog.write.every(({ authorization }: { authorization: string }) => authorization === "required"));
  assert.equal((await run(["tools", "--config", "/does-not-exist"])).code, 2);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
  const http = await service(t);
  const config: Config = {
    targets: [
      { name: "app", probe: { url: http.url } },
      { name: "peer", probe: { url: http.url }, recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] } },
    ],
    businesses: [
      { name: "health", mode: "all", checks: [{ id: "a", target: "app", test: "http-health" }] },
      { name: "fleet", mode: "all", checks: [{ id: "p", target: "peer", test: "http-health" }], write: { target: "peer", when: "p" } },
    ],
  };
  await writeFile(configPath, JSON.stringify(config));
  const watch = spawn(process.execPath, [cli, "watch", "--config", configPath, "-t", "app"], { cwd, env, stdio: "ignore" });
  const closed = once(watch, "close");
  t.after(async () => {
    watch.kill("SIGTERM");
    await closed;
  });
  await waitFor(async () => JSON.parse((await run(["status", "--runtime"])).stdout).status === "running");
  for (const args of [[], ["--config", configPath]]) {
    const result = await run(["list", ...args, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const listing = JSON.parse(result.stdout);
    assert.deepEqual(listing.watch, { status: "confirmed", targets: ["app"] });
    assert.deepEqual(listing.targets.map(({ name, watched }: { name: string; watched: boolean }) => [name, watched]),
      [["app", true], ["peer", false]]);
    assert.deepEqual(listing.businesses.map(({ name, watchCoverage }: { name: string; watchCoverage: string }) => [name, watchCoverage]),
      [["health", "covered"], ["fleet", "outside-watch"]]);
    assert.equal(listing.businesses[1].write.target, "peer");
  }
  const implicit = await run(["list"]);
  assert.match(implicit.stdout, /^app\t.*\tread-only\n$/);
  assert.equal((await run(["handle", "--business", "fleet", "--human"])).code, 2);
  const candidate = join(cwd, "candidate.json");
  await writeFile(candidate, JSON.stringify(config));
  assert.equal(JSON.parse((await run(["list", "-c", candidate, "--json"])).stdout).watch.status, "not-watched");
});

test("watch streams events in each format and keeps quiet-period ledger semantics", async (t) => {
  const { cwd, configPath, stateDir, env } = await workspace(t);
  const http = await service(t);
  await writeFile(configPath, JSON.stringify({ targets: [{ name: "app", probe: { url: http.url, intervalMs: 100 } }] }));
  for (const [index, mode] of modes.entries()) {
    const cycleEnv = { ...env, IOA_STATE_DIR: join(stateDir, String(index)) };
    const child = spawn(process.execPath, [...(mode.terminal ? tty : []), cli, "watch", "-c", configPath, "--all-records", ...mode.flags],
      { cwd, env: cycleEnv, stdio: ["ignore", "pipe", "ignore"] });
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    try {
      const event = mode.human ? /app  Healthy/g : /"outcome":"healthy"/g;
      await waitFor(async () => (output.match(event)?.length ?? 0) >= 2);
    } finally {
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0);
    }
    if (!mode.human) assert.ok(output.trim().split("\n").every((line) => JSON.parse(line).outcome === "healthy"));
    const ledger = await exec(process.execPath, [cli, "incidents", "--json"], { cwd, env: cycleEnv });
    assert.equal(JSON.parse(ledger.stdout).count, 1);
  }
});
