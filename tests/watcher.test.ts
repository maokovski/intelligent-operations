import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appendIncident, defaultStateDir, readRecentIncidents } from "../src/incidents/store.ts";
import { watchTargets } from "../src/monitor/watcher.ts";
import { acquireTargetLock, initialTargetState, listTargetStates, loadTargetState, saveTargetState } from "../src/supervisor/state.ts";
import type { Config, IncidentRecord } from "../src/types.ts";
import { createAlertRecord, enqueueAlert, readPendingAlerts } from "../src/verification/notifier.ts";
import { freePort, leaveOrphanedTargetLock, waitFor } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function makeRecord(target: string, outcome: IncidentRecord["outcome"] = "healthy"): IncidentRecord {
  const now = new Date().toISOString();
  return {
    id: `${target}-${Math.random().toString(16).slice(2)}`,
    target,
    startedAt: now,
    endedAt: now,
    outcome,
    evidence: { initialProbe: { ok: outcome === "healthy", latencyMs: 1, at: now } },
  };
}

test("watchTargets runs multiple targets up to maxCycles cleanly", async () => {
  const config: Config = {
    targets: [
      { name: "svc-a", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } },
      { name: "svc-b", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } },
    ],
  };
  const counts = new Map<string, number>();

  await watchTargets(config, {
    maxCycles: 2,
    handleImpl: async (target) => {
      counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
      return makeRecord(target.name);
    },
    onRecord: () => undefined,
  });

  assert.equal(counts.get("svc-a"), 2);
  assert.equal(counts.get("svc-b"), 2);
});

test("watchTargets exits promptly when aborted mid-sleep", async () => {
  const config: Config = {
    targets: [{ name: "slow-sleep", probe: { url: "http://127.0.0.1:9/health", intervalMs: 60_000 } }],
  };
  const controller = new AbortController();
  const started = Date.now();

  await watchTargets(config, {
    signal: controller.signal,
    handleImpl: async (target) => {
      setTimeout(() => controller.abort(), 40);
      return makeRecord(target.name);
    },
  });

  assert.ok(Date.now() - started < 1000);
});

test("watchTargets isolates errors per target without stopping sibling targets", async () => {
  const config: Config = {
    targets: [
      { name: "failing-loop", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } },
      { name: "healthy-loop", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } },
    ],
  };
  const errors: string[] = [];
  const records: string[] = [];

  await watchTargets(config, {
    maxCycles: 2,
    handleImpl: async (target) => {
      if (target.name === "failing-loop") {
        throw new Error("boom");
      }
      return makeRecord(target.name);
    },
    onRecord: (record) => records.push(record.target),
    onError: (target, err) => errors.push(`${target.name}:${err instanceof Error ? err.message : String(err)}`),
  });

  assert.equal(errors.length, 2);
  assert.deepEqual(records, ["healthy-loop", "healthy-loop"]);
});

test("watchTargets runs sequential non-overlapping cycles when tick exceeds intervalMs", async () => {
  const config: Config = {
    targets: [{ name: "slow-tick", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } }],
  };
  let active = 0;
  let maxConcurrent = 0;

  await watchTargets(config, {
    maxCycles: 2,
    handleImpl: async (target) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((resolve) => setTimeout(resolve, 140));
      active -= 1;
      return makeRecord(target.name);
    },
  });

  assert.equal(maxConcurrent, 1);
});

test("readRecentIncidents returns newest-first, filters by target, respects limit, and ignores corrupt lines", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ioa-incidents-read-"));
  assert.deepEqual(await readRecentIncidents(stateDir), []);

  const rec1: IncidentRecord = {
    id: "1",
    target: "svc-a",
    startedAt: "2026-11-28T10:00:00.000Z",
    endedAt: "2026-11-28T10:00:01.000Z",
    outcome: "healthy",
    evidence: {},
  };
  const rec2: IncidentRecord = {
    id: "2",
    target: "svc-b",
    startedAt: "2026-11-29T10:00:00.000Z",
    endedAt: "2026-11-29T10:00:01.000Z",
    outcome: "escalated",
    evidence: { reason: "down" },
  };
  const rec3: IncidentRecord = {
    id: "3",
    target: "svc-a",
    startedAt: "2026-11-29T12:00:00.000Z",
    endedAt: "2026-11-29T12:00:01.000Z",
    outcome: "recovered",
    evidence: {},
  };

  await appendIncident(rec1, stateDir);
  const day2File = await appendIncident(rec2, stateDir);
  await appendIncident(rec3, stateDir);
  await writeFile(day2File, "{corrupt-trailing-line\n", { flag: "a", encoding: "utf8" });

  const latestTwo = await readRecentIncidents(stateDir, { limit: 2 });
  assert.deepEqual(
    latestTwo.map((r) => r.id),
    ["3", "2"],
  );

  const onlyA = await readRecentIncidents(stateDir, { target: "svc-a", limit: 10 });
  assert.deepEqual(
    onlyA.map((r) => r.id),
    ["3", "1"],
  );
});

test("CLI status and incidents inspect persisted state, alerts, and incident history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-inspect-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "alpha",
          probe: { url: "http://127.0.0.1:9/health", intervalMs: 500 },
          recovery: { kind: "restart", allowed: true, executable: "/usr/bin/true", args: [] },
          policy: { severity: "high", priority: "P1", handler: "deterministic" },
        },
        {
          name: "beta",
          probe: { url: "http://127.0.0.1:9/health" },
        },
      ],
    }),
  );

  await saveTargetState(
    {
      ...initialTargetState("alpha", "2026-11-30T00:00:00.000Z"),
      lifecycle: "escalated",
      consecutiveFailures: 3,
      openIncidentId: "inc-alpha",
      lastOutcome: "escalated",
    },
    stateDir,
  );
  const inc: IncidentRecord = {
    id: "inc-alpha",
    target: "alpha",
    startedAt: "2026-11-30T00:00:00.000Z",
    endedAt: "2026-11-30T00:00:01.000Z",
    outcome: "escalated",
    evidence: { reason: "down" },
  };
  await appendIncident(inc, stateDir);
  await enqueueAlert(createAlertRecord(inc, { severity: "high", priority: "P1" }), stateDir);

  const statusOut = await execFileAsync(process.execPath, [cliPath, "status", "-c", configPath], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
  });
  const statusJson = JSON.parse(statusOut.stdout) as {
    targets: Array<{ target: string; lifecycle: string; consecutiveFailures: number; authorized: boolean }>;
    pendingAlerts: { count: number };
  };
  assert.equal(statusJson.targets.length, 2);
  assert.equal(statusJson.targets[0]?.target, "alpha");
  assert.equal(statusJson.targets[0]?.lifecycle, "escalated");
  assert.equal(statusJson.targets[0]?.consecutiveFailures, 3);
  assert.equal(statusJson.targets[0]?.authorized, true);
  assert.equal(statusJson.targets[1]?.target, "beta");
  assert.equal(statusJson.targets[1]?.lifecycle, "idle");
  assert.equal(statusJson.pendingAlerts.count, 1);

  const incidentsOut = await execFileAsync(
    process.execPath,
    [cliPath, "incidents", "-t", "alpha", "-n", "5"],
    { env: { ...process.env, IOA_STATE_DIR: stateDir } },
  );
  const incidentsJson = JSON.parse(incidentsOut.stdout) as {
    count: number;
    incidents: Array<{ id: string }>;
  };
  assert.equal(incidentsJson.count, 1);
  assert.equal(incidentsJson.incidents[0]?.id, "inc-alpha");
});

test("watch records transitions but leaves steady health out of the ledger and stdout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-watch-transitions-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  let healthy = true;
  const server = http.createServer((_req, res) => {
    res.writeHead(healthy ? 200 : 503);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const target = "transition-test";
  await writeFile(configPath, JSON.stringify({
    targets: [{ name: target, probe: { url: `http://127.0.0.1:${port}`, intervalMs: 100 } }],
  }));
  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  const output = () => stdout.slice(0, stdout.lastIndexOf("\n") + 1).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as IncidentRecord);

  await waitFor(async () => output().some((record) => record.outcome === "healthy"));
  const first = (await loadTargetState(target, stateDir)).lastProbeAt;
  await waitFor(async () => (await loadTargetState(target, stateDir)).lastProbeAt !== first);
  assert.equal(output().length, 1);
  assert.equal((await readRecentIncidents(stateDir)).length, 1);

  healthy = false;
  await waitFor(async () => output().some((record) => record.outcome === "escalated"));
  healthy = true;
  await waitFor(async () => output().some((record) => record.outcome === "resolved_externally"));
  const transition = (await loadTargetState(target, stateDir)).lastProbeAt;
  await waitFor(async () => (await loadTargetState(target, stateDir)).lastProbeAt !== transition);
  const ledger = await readRecentIncidents(stateDir);
  assert.equal(ledger.filter((record) => record.outcome === "healthy").length, 1);
  const closure = ledger.find((record) => record.outcome === "resolved_externally");
  assert.equal(closure?.evidence.initialProbe?.ok, true);
  assert.ok(closure?.evidence.resolvedIncidentId);
  assert.ok(ledger.some((record) => record.outcome === "escalated"));
  assert.deepEqual(output().map((record) => record.id), ledger.toReversed().map((record) => record.id));
});

test("CLI watch emits JSONL incident lines and exits cleanly on SIGTERM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-watch-"));
  const stateDir = join(dir, "state");
  const port = await freePort();
  const configPath = join(dir, "targets.json");

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "watch-target",
          probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 100, intervalMs: 5000 },
        },
      ],
    }),
  );

  const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  await waitFor(async () => stdout.includes("\n"));
  child.kill("SIGTERM");

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (codeOut) => resolve(codeOut));
  });
  assert.equal(exitCode, 0);

  const firstLine = JSON.parse(stdout.trim().split("\n")[0] ?? "{}") as { target?: string; outcome?: string };
  assert.equal(firstLine.target, "watch-target");
  assert.equal(firstLine.outcome, "escalated");
});

test("CLI watch SIGTERM during in-flight initialProbe stops cleanly without corrupting state or alerting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-watch-inflight-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");
  let requestArrived = false;
  const openSockets = new Set<import("node:net").Socket>();

  const stalledServer = http.createServer((_req, _res) => {
    requestArrived = true;
    // Deliberately hang until aborted by client.
  });
  stalledServer.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve) => stalledServer.listen(0, "127.0.0.1", resolve));
  const port = (stalledServer.address() as AddressInfo).port;

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        targets: [
          {
            name: "stalled-watch-svc",
            probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 10_000, intervalMs: 5000 },
            recovery: { kind: "restart", allowed: false, executable: "/usr/bin/true", args: [] },
            policy: { severity: "critical", priority: "P0", handler: "escalate" },
          },
        ],
      }),
    );

    const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
      env: { ...process.env, IOA_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    await waitFor(async () => requestArrived);
    child.kill("SIGTERM");

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("close", (codeOut) => resolve(codeOut));
    });
    assert.equal(exitCode, 0);

    const line = JSON.parse(stdout.trim().split("\n")[0] ?? "{}") as {
      outcome?: string;
      evidence?: { reason?: string; alertId?: string };
    };
    assert.equal(line.outcome, "stopped");
    assert.equal(line.evidence?.reason, "probe cancelled before classification");
    assert.equal(line.evidence?.alertId, undefined);
    assert.deepEqual(await listTargetStates(stateDir), []);
    assert.deepEqual(await readPendingAlerts(stateDir), []);
  } finally {
    for (const socket of openSockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
  }
});

test("CLI watch --target filters to one target and rejects empty targets or unknown --target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-watch-filter-"));
  const stateDir = join(dir, "state");
  const multiConfig = join(dir, "multi.json");
  const emptyConfig = join(dir, "empty.json");

  await writeFile(
    multiConfig,
    JSON.stringify({
      targets: [
        { name: "only-this", probe: { url: "http://127.0.0.1:9/health", timeoutMs: 100, intervalMs: 5000 } },
        { name: "not-this", probe: { url: "http://127.0.0.1:9/health", timeoutMs: 100, intervalMs: 5000 } },
      ],
    }),
  );
  await writeFile(emptyConfig, JSON.stringify({ targets: [] }));

  const child = spawn(process.execPath, [cliPath, "watch", "-c", multiConfig, "-t", "only-this"], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  await waitFor(async () => stdout.includes("\n"));
  child.kill("SIGTERM");
  const watchExit = await new Promise<number | null>((resolve) => child.once("close", resolve));
  assert.equal(watchExit, 0);

  const emitted = stdout
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { target?: string }).target);
  assert.deepEqual(emitted, ["only-this"]);

  for (const args of [
    ["watch", "-c", emptyConfig],
    ["watch", "-c", multiConfig, "-t", "missing"],
    ["status", "-c", multiConfig, "-t", "missing"],
    ["incidents", "--limit", "0"],
    ["incidents", "--limit", "501"],
    ["incidents", "--limit", "abc"],
  ]) {
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, ...args], {
        env: { ...process.env, IOA_STATE_DIR: stateDir },
      }),
      (err: unknown) => (err as { code?: unknown }).code === 2,
    );
  }
});

test("CLI status and incidents stay read-only on uninitialized IOA_STATE_DIR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-readonly-"));
  const stateDir = join(dir, "never-created");
  const configPath = join(dir, "targets.json");
  await writeFile(
    configPath,
    JSON.stringify({ targets: [{ name: "ro-svc", probe: { url: "http://127.0.0.1:9/health" } }] }),
  );

  const statusOut = await execFileAsync(process.execPath, [cliPath, "status", "-c", configPath], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
  });
  const statusJson = JSON.parse(statusOut.stdout) as {
    targets: Array<{ lifecycle: string }>;
    pendingAlerts: { count: number };
  };
  assert.equal(statusJson.targets[0]?.lifecycle, "idle");
  assert.equal(statusJson.pendingAlerts.count, 0);

  const incOut = await execFileAsync(process.execPath, [cliPath, "incidents"], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
  });
  const incJson = JSON.parse(incOut.stdout) as { count: number; incidents: unknown[] };
  assert.equal(incJson.count, 0);
  assert.deepEqual(incJson.incidents, []);

  await assert.rejects(access(stateDir));
});

test("watchTargets early-return guards, defaultStateDir whitespace fallback, and readRecentIncidents NaN limit", async () => {
  let called = 0;
  const aborted = new AbortController();
  aborted.abort();

  await watchTargets({ targets: [] }, { handleImpl: async () => { called += 1; return makeRecord("x"); } });
  await watchTargets(
    { targets: [{ name: "a", probe: { url: "http://127.0.0.1:9/health" } }] },
    { maxCycles: 0, handleImpl: async () => { called += 1; return makeRecord("a"); } },
  );
  await watchTargets(
    { targets: [{ name: "a", probe: { url: "http://127.0.0.1:9/health" } }] },
    { signal: aborted.signal, handleImpl: async () => { called += 1; return makeRecord("a"); } },
  );
  assert.equal(called, 0);

  const previous = process.env.IOA_STATE_DIR;
  try {
    process.env.IOA_STATE_DIR = "   ";
    assert.equal(defaultStateDir(), join(homedir(), ".intelligent-operations"));
  } finally {
    if (previous === undefined) {
      delete process.env.IOA_STATE_DIR;
    } else {
      process.env.IOA_STATE_DIR = previous;
    }
  }

  const stateDir = await mkdtemp(join(tmpdir(), "ioa-nan-limit-"));
  await appendIncident(makeRecord("svc-nan"), stateDir);
  const res = await readRecentIncidents(stateDir, { limit: Number.NaN });
  assert.equal(res.length, 1);
});

test("watchTargets passes allTargets so filtered child watch still checks parent dependency", async () => {
  const parent: Config["targets"][number] = {
    name: "parent-nic",
    probe: { kind: "interface", interface: "en1" },
  };
  const child: Config["targets"][number] = {
    name: "child-svc",
    probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 },
    dependsOn: ["parent-nic"],
  };

  let receivedAllTargets: readonly Config["targets"][number][] | undefined;
  await watchTargets(
    { targets: [child] },
    {
      allTargets: [parent, child],
      maxCycles: 1,
      handleImpl: async (target, options) => {
        receivedAllTargets = options.allTargets;
        return makeRecord(target.name);
      },
    },
  );

  assert.deepEqual(
    receivedAllTargets?.map((t) => t.name),
    ["parent-nic", "child-svc"],
  );
});

test("CLI validate, list, and status support mixed capability probes read-only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-validate-"));
  const stateDir = join(dir, "never-created");
  const configPath = join(dir, "targets.json");
  const badConfigPath = join(dir, "bad.json");

  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        targets: [
          {
            name: "web-ok",
            probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 1000 },
          },
          {
            name: "tcp-ok",
            probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 1000 },
            dependsOn: ["web-ok"],
          },
          ...(process.platform === "darwin"
            ? [{
                name: "dns-settings",
                probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], timeoutMs: 2000 },
              }]
            : []),
        ],
      }),
    );

    await writeFile(
      badConfigPath,
      JSON.stringify({
        targets: [
          {
            name: "unlisted-command",
            probe: { kind: "command", argv: [process.execPath, "--version"] },
          },
        ],
      }),
    );

    const validateOut = await execFileAsync(process.execPath, [cliPath, "validate", "-c", configPath], {
      env: { ...process.env, IOA_STATE_DIR: stateDir },
    });
    const validateJson = JSON.parse(validateOut.stdout) as {
      valid: boolean;
      targetCount: number;
      targets: Array<{ target: string; probeKind: string; probe: string; dependsOn: string[] }>;
    };
    assert.equal(validateJson.valid, true);
    assert.equal(validateJson.targetCount, process.platform === "darwin" ? 3 : 2);
    assert.equal(validateJson.targets[1]?.probeKind, "tcp");
    assert.equal(validateJson.targets[1]?.probe, `tcp://127.0.0.1:${port}`);
    assert.deepEqual(validateJson.targets[1]?.dependsOn, ["web-ok"]);

    const validateProbeOut = await execFileAsync(
      process.execPath,
      [cliPath, "validate", "-c", configPath, "--probe"],
      { env: { ...process.env, IOA_STATE_DIR: stateDir } },
    );
    const validateProbeJson = JSON.parse(validateProbeOut.stdout) as {
      valid: boolean;
      probesOk: boolean;
      targets: Array<{ probeResult: { ok: boolean; summary?: string } }>;
    };
    assert.equal(validateProbeJson.valid, true);
    assert.equal(validateProbeJson.probesOk, true);
    assert.equal(validateProbeJson.targets.every((t) => t.probeResult.ok), true);
    if (process.platform === "darwin") {
      assert.equal(validateProbeJson.targets[2]?.probeResult.summary, undefined);
    }

    const listOut = await execFileAsync(process.execPath, [cliPath, "list", "-c", configPath], {
      env: { ...process.env, IOA_STATE_DIR: stateDir },
    });
    assert.match(listOut.stdout, /tcp-ok\ttcp:\/\/127\.0\.0\.1:/);

    const statusOut = await execFileAsync(process.execPath, [cliPath, "status", "-c", configPath], {
      env: { ...process.env, IOA_STATE_DIR: stateDir },
    });
    const statusJson = JSON.parse(statusOut.stdout) as {
      targets: Array<{ target: string; probeKind: string; probe: string; url?: string }>;
    };
    assert.equal(statusJson.targets[0]?.probeKind, "http");
    assert.ok(typeof statusJson.targets[0]?.url === "string");
    assert.equal(statusJson.targets[1]?.probeKind, "tcp");
    assert.equal(statusJson.targets[1]?.url, undefined);

    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "validate", "-c", badConfigPath, "--probe"], {
        env: { ...process.env, IOA_STATE_DIR: stateDir },
      }),
      (err: unknown) => (err as { code?: unknown }).code === 1,
    );

    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "validate", "-c", configPath, "-t", "missing"], {
        env: { ...process.env, IOA_STATE_DIR: stateDir },
      }),
      (err: unknown) => (err as { code?: unknown }).code === 2,
    );

    const downPort = await freePort();
    const downConfigPath = join(dir, "down.json");
    await writeFile(
      downConfigPath,
      JSON.stringify({
        targets: [{ name: "tcp-down", probe: { kind: "tcp", host: "127.0.0.1", port: downPort, timeoutMs: 300 } }],
      }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "validate", "-c", downConfigPath, "--probe"], {
        env: { ...process.env, IOA_STATE_DIR: stateDir },
      }),
      (err: unknown) => (err as { code?: unknown }).code === 1,
    );

    await assert.rejects(access(stateDir));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("CLI pause validates target and TTL before creating state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-pause-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state-root");
  const configPath = join(dir, "targets.json");
  const target = "maintenance-target";
  await writeFile(configPath, JSON.stringify({
    targets: [{ name: target, probe: { url: "http://127.0.0.1:9/health" } }],
  }));
  const run = (command: string, ...args: string[]) => execFileAsync(
    process.execPath, [cliPath, command, "-c", configPath, ...args],
    { env: { ...process.env, IOA_STATE_DIR: stateDir } },
  );

  const invalidArguments: Array<[string, ...string[]]> = [
    ["pause"],
    ["pause", "-t", "missing"],
    ["resume", "-t", "missing"],
    ["resume", "-t", target, "--ttl", "1m"],
    ...["", "0m", "0h", "121m", "3h", "2.5h", "30", "30s", "1h30m"].map<[string, ...string[]]>(
      (value) => ["pause", "-t", target, "--ttl=" + value],
    ),
  ];
  for (const [command, ...args] of invalidArguments) {
    await assert.rejects(run(command, ...args), { code: 2 });
  }
  await assert.rejects(access(stateDir), { code: "ENOENT" });

  for (const [args, durationMs] of [
    [[], 30 * 60_000],
    [["--ttl", "45m"], 45 * 60_000],
    [["--ttl", "2h"], 120 * 60_000],
  ] as const) {
    const started = Date.now();
    const { stdout } = await run("pause", "-t", target, ...args);
    const result = JSON.parse(stdout) as { status: string; pausedUntil: string };
    assert.equal(result.status, "paused");
    assert.equal((await loadTargetState(target, stateDir)).pausedUntil, result.pausedUntil);
    const expiry = Date.parse(result.pausedUntil);
    assert.ok(expiry >= started + durationMs && expiry <= Date.now() + durationMs);
  }
});

test("CLI maintenance reports busy while the lock owner is alive regardless of lock age", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-maintenance-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state-root");
  const configPath = join(dir, "targets.json");
  const target = "maintenance-target";
  await writeFile(configPath, JSON.stringify({
    targets: [{ name: target, probe: { url: "http://127.0.0.1:9/health" } }],
  }));
  const lock = await acquireTargetLock(target, stateDir);
  assert.ok(lock);
  const lockDir = join(stateDir, "state");
  const [entry] = await readdir(lockDir);
  assert.ok(typeof entry === "string" && entry.endsWith(".lock"));
  const path = join(lockDir, entry);
  const payload = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...payload, acquiredAt: "2000-01-01T00:00:00Z" }));
  try {
    for (const command of ["pause", "resume"]) {
      await assert.rejects(
        execFileAsync(process.execPath, [cliPath, command, "-c", configPath, "-t", target], {
          env: { ...process.env, IOA_STATE_DIR: stateDir },
        }),
        (error: unknown) => {
          const result = error as { code: number; stdout: string };
          assert.equal(result.code, 3);
          assert.equal(JSON.parse(result.stdout).status, "busy");
          return true;
        },
      );
    }
    assert.deepEqual(await listTargetStates(stateDir), []);
  } finally {
    await lock.release();
  }
});

test("CLI pause, resume, and handle recover orphaned locks without retrying uncertain actions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-maintenance-orphan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state-root");
  const configPath = join(dir, "targets.json");
  const target = "maintenance-orphan";
  const actionMarker = join(dir, "unexpected-action");
  const port = await freePort();
  await writeFile(configPath, JSON.stringify({
    targets: [{
      name: target,
      probe: { url: `http://127.0.0.1:${port}/health` },
      recovery: {
        kind: "restart", allowed: true, executable: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'unexpected')", actionMarker],
      },
    }],
  }));
  const before = {
    ...initialTargetState(target),
    lastUnknownAt: "2026-12-02T00:00:00.000Z",
    openIncidentId: "in-flight",
    consecutiveFailures: 2,
  };
  await saveTargetState(before, stateDir);
  const run = async (command: string) => JSON.parse((await execFileAsync(
    process.execPath, [cliPath, command, "-c", configPath, "-t", target],
    { env: { ...process.env, IOA_STATE_DIR: stateDir } },
  )).stdout);

  await leaveOrphanedTargetLock(target, stateDir);
  assert.equal((await run("pause")).status, "paused");
  assert.ok((await loadTargetState(target, stateDir)).pausedUntil);
  await leaveOrphanedTargetLock(target, stateDir);
  assert.equal((await run("resume")).status, "resumed");
  const resumed = await loadTargetState(target, stateDir);
  assert.deepEqual(resumed, { ...before, updatedAt: resumed.updatedAt });

  await leaveOrphanedTargetLock(target, stateDir);
  await assert.rejects(run("handle"), (error: unknown) => {
    const failure = error as { code: number; stdout: string };
    assert.equal(failure.code, 1);
    const record: IncidentRecord = JSON.parse(failure.stdout);
    assert.equal(record.outcome, "unknown");
    assert.equal(record.evidence.classification?.decision, "unknown_guard");
    assert.equal(record.evidence.initialProbe?.ok, false);
    assert.equal(record.evidence.action, undefined);
    return true;
  });
  await assert.rejects(access(actionMarker), { code: "ENOENT" });
  const guarded = await loadTargetState(target, stateDir);
  assert.equal(guarded.lastUnknownAt, before.lastUnknownAt);
  assert.equal(guarded.openIncidentId, before.openIncidentId);
  assert.ok(!(await readdir(join(stateDir, "state"))).some((entry) => entry.endsWith(".lock")));
});

test("real watch hands off after an in-flight action and keeps probing across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-watch-maintenance-"));
  const stateDir = join(dir, "state-root");
  const configPath = join(dir, "targets.json");
  const startedFile = join(dir, "actions");
  const releaseFile = join(dir, "release");
  const action = join(dir, "action.mjs");
  const target = "maintenance-target";
  const sibling = "sibling";
  const healthy = { target: false, sibling: true };
  const server = http.createServer((req, res) => {
    res.writeHead((req.url === "/sibling" ? healthy.sibling : healthy.target) ? 200 : 503);
    res.end();
  });
  let stopWatch: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopWatch?.();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;

  await writeFile(action, [
    'import { appendFileSync, existsSync } from "node:fs";',
    "appendFileSync(" + JSON.stringify(startedFile) + ', "start\\n");',
    "while (!existsSync(" + JSON.stringify(releaseFile) + ")) {",
    "  await new Promise((resolve) => setTimeout(resolve, 20));",
    "}",
  ].join("\n"));
  await writeFile(configPath, JSON.stringify({
    targets: [
      {
        name: target,
        probe: { url: "http://127.0.0.1:" + port + "/target", intervalMs: 250 },
        dependsOn: [sibling],
        recovery: { kind: "restart", allowed: true, executable: process.execPath, args: [action] },
        verification: { attempts: 1 },
      },
      {
        name: sibling,
        probe: { url: "http://127.0.0.1:" + port + "/sibling", intervalMs: 100 },
        policy: { handler: "escalate" },
      },
    ],
  }));

  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const run = async (command: string) => {
    const { stdout } = await execFileAsync(
      process.execPath, [cliPath, command, "-c", configPath, "-t", target], { env },
    );
    return JSON.parse(stdout);
  };
  const start = () => {
    const child = spawn(process.execPath, [cliPath, "watch", "-c", configPath], {
      env, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    stopWatch = async () => {
      child.kill("SIGTERM");
      assert.equal(await closed, 0, stderr);
    };
    return stopWatch;
  };
  const targetRecords = () => readRecentIncidents(stateDir, { target, limit: 30 });

  const stopFirstWatch = start();
  await waitFor(() => access(startedFile).then(() => true, () => false));
  const executing = await loadTargetState(target, stateDir);
  assert.equal(executing.lifecycle, "executing");
  await assert.rejects(run("pause"), (error: unknown) => {
    const result = error as { code: number; stdout: string };
    assert.equal(result.code, 3);
    assert.equal(JSON.parse(result.stdout).status, "busy");
    return true;
  });
  assert.deepEqual(await loadTargetState(target, stateDir), executing);
  healthy.target = true;
  await writeFile(releaseFile, "");
  await waitFor(async () => (await targetRecords()).some((record) => record.outcome === "recovered"));

  await waitFor(async () => {
    try {
      assert.equal((await run("pause")).status, "paused");
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 3) return false;
      throw error;
    }
  });
  healthy.target = false;
  healthy.sibling = false;
  await waitFor(async () => (await targetRecords()).some((record) =>
    record.evidence.classification?.decision === "paused" && record.evidence.initialProbe?.ok === false));
  await waitFor(async () => (await readPendingAlerts(stateDir)).some((alert) => alert.target === sibling));
  await stopFirstWatch();
  assert.deepEqual((await readPendingAlerts(stateDir)).map((alert) => alert.target), [sibling]);
  assert.equal(await readFile(startedFile, "utf8"), "start\n");

  const persistedPause = await loadTargetState(target, stateDir);
  assert.equal((await run("status")).targets[0].paused, true);
  assert.equal((await run("status")).targets[0].pausedUntil, persistedPause.pausedUntil);
  healthy.target = true;
  const stopSecondWatch = start();
  await waitFor(async () => (await targetRecords()).some((record) =>
    record.evidence.classification?.decision === "paused" && record.evidence.initialProbe?.ok === true));
  await stopSecondWatch();
  stopWatch = undefined;

  healthy.target = false;
  const observed = await run("handle") as IncidentRecord;
  assert.equal(observed.evidence.classification?.decision, "paused");
  assert.equal(observed.evidence.classification?.pausedUntil, persistedPause.pausedUntil);
  assert.equal(observed.evidence.initialProbe?.ok, false);
  assert.equal(observed.evidence.dependencyCheck, undefined);
  assert.equal(observed.evidence.route, undefined);

  const beforeResume = await loadTargetState(target, stateDir);
  assert.equal((await run("resume")).status, "resumed");
  const resumedState = await loadTargetState(target, stateDir);
  const { pausedUntil, updatedAt, ...guardrails } = beforeResume;
  assert.ok(pausedUntil);
  assert.deepEqual(resumedState, { ...guardrails, updatedAt: resumedState.updatedAt });
  assert.equal((await run("resume")).status, "not_paused");
  assert.deepEqual(await loadTargetState(target, stateDir), resumedState);
  const status = (await run("status")).targets[0];
  assert.equal(status.paused, false);
  assert.equal(status.pausedUntil, null);

  const next = await run("handle") as IncidentRecord;
  assert.equal(next.evidence.initialProbe?.ok, false);
  assert.equal(next.evidence.classification?.decision, "suppressed");
  assert.equal(await readFile(startedFile, "utf8"), "start\n");

  const expiredAt = new Date(Date.now() - 1000).toISOString();
  await saveTargetState({ ...resumedState, pausedUntil: expiredAt }, stateDir);
  const expiredStatus = (await run("status")).targets[0];
  assert.equal(expiredStatus.paused, false);
  assert.equal(expiredStatus.pausedUntil, expiredAt);
  assert.equal((await loadTargetState(target, stateDir)).pausedUntil, expiredAt);
  healthy.target = true;
  const afterExpiry = await run("handle") as IncidentRecord;
  assert.equal(afterExpiry.evidence.initialProbe?.ok, true);
  assert.equal(afterExpiry.evidence.classification?.decision, "healthy");
  assert.equal((await loadTargetState(target, stateDir)).pausedUntil, undefined);
});

test("watchTargets forwards recordHealthyHeartbeat: false, onIncident, and handles omitted or zero intervalMs", async () => {
  let seenRecordHealthyHeartbeat: boolean | undefined;
  let seenOnIncident: unknown;
  const sentinelOnIncident = () => undefined;
  const ctrl = new AbortController();

  await watchTargets(
    { targets: [{ name: "default-interval", probe: { url: "http://127.0.0.1:9/health" } }] },
    {
      signal: ctrl.signal,
      onIncident: sentinelOnIncident,
      handleImpl: async (target, options) => {
        seenRecordHealthyHeartbeat = options.recordHealthyHeartbeat;
        seenOnIncident = options.onIncident;
        ctrl.abort();
        return makeRecord(target.name);
      },
    },
  );
  assert.equal(seenRecordHealthyHeartbeat, false);
  assert.equal(seenOnIncident, sentinelOnIncident);

  let zeroCycles = 0;
  await watchTargets(
    { targets: [{ name: "zero-interval", probe: { url: "http://127.0.0.1:9/health", intervalMs: 0 } }] },
    {
      maxCycles: 2,
      handleImpl: async (target) => {
        zeroCycles += 1;
        return makeRecord(target.name);
      },
    },
  );
  assert.equal(zeroCycles, 2);
});
