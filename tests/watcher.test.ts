import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, writeFile } from "node:fs/promises";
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
import { initialTargetState, listTargetStates, saveTargetState } from "../src/supervisor/state.ts";
import type { Config, IncidentRecord } from "../src/types.ts";
import { createAlertRecord, enqueueAlert, readPendingAlerts } from "../src/verification/notifier.ts";
import { waitFor } from "./helpers.ts";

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
          recovery: { kind: "restart", allowed: true, command: "true" },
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

test("CLI watch emits JSONL incident lines and exits cleanly on SIGTERM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cli-watch-"));
  const stateDir = join(dir, "state");
  const configPath = join(dir, "targets.json");

  await writeFile(
    configPath,
    JSON.stringify({
      targets: [
        {
          name: "watch-target",
          probe: { url: "http://127.0.0.1:9/health", timeoutMs: 100, intervalMs: 5000 },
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
            recovery: { kind: "restart", allowed: false, command: "true" },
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
