import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleTarget } from "../src/supervisor/handle.ts";
import type { TargetConfig } from "../src/types.ts";
import { freePort, httpHealthy, waitFor } from "./helpers.ts";

const servicePath = fileURLToPath(new URL("./fixtures/service.mjs", import.meta.url));
const restartPath = fileURLToPath(new URL("./fixtures/restart-service.mjs", import.meta.url));

function buildTarget(port: number, pidFile: string, allowed = true): TargetConfig {
  return {
    name: "fixture-service",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 500 },
    recovery: {
      kind: "restart",
      allowed,
      command: `"${process.execPath}" "${restartPath}" ${port} "${pidFile}"`,
      timeoutMs: 10_000,
    },
    verification: { attempts: 10, delayMs: 200 },
  };
}

async function startService(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [servicePath, String(port)], { stdio: "ignore" });
  await waitFor(async () => httpHealthy(`http://127.0.0.1:${port}/health`));
  return child;
}

async function killChild(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

test("restarts a dead service and verifies recovery independently", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const pidFile = join(dir, "service.pid");
  const stateDir = join(dir, "state");
  const url = `http://127.0.0.1:${port}/health`;

  const child = await startService(port);
  await killChild(child);
  await waitFor(async () => !(await httpHealthy(url)));

  const record = await handleTarget(buildTarget(port, pidFile), { stateDir });

  assert.equal(record.outcome, "recovered");
  assert.equal(record.evidence.initialProbe.ok, false);
  assert.equal(record.evidence.action?.ok, true);
  assert.equal(record.evidence.verification?.ok, true);
  assert.ok((record.evidence.verification?.observed.length ?? 0) >= 1);

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }

  const incidentFile = join(stateDir, "incidents", `${record.startedAt.slice(0, 10)}.jsonl`);
  const lines = (await readFile(incidentFile, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const stored = JSON.parse(lines[0] ?? "{}") as { outcome?: string; target?: string };
  assert.equal(stored.outcome, "recovered");
  assert.equal(stored.target, "fixture-service");
});

test("escalates without acting when recovery is not authorized", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const marker = join(dir, "action-ran");
  const target: TargetConfig = {
    name: "read-only-target",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 300 },
    recovery: { kind: "restart", allowed: false, command: `touch "${marker}"` },
    verification: { attempts: 1, delayMs: 0 },
  };

  const record = await handleTarget(target, { stateDir: join(dir, "state") });

  assert.equal(record.outcome, "escalated");
  assert.equal(record.evidence.action, undefined);
  assert.equal(record.evidence.reason, "no authorized recovery action");
  await assert.rejects(access(marker));
});

test("records a healthy check without running recovery", async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), "ioa-handle-"));
  const pidFile = join(dir, "should-not-exist.pid");
  const child = await startService(port);
  try {
    const record = await handleTarget(buildTarget(port, pidFile), { stateDir: join(dir, "state") });
    assert.equal(record.outcome, "healthy");
    assert.equal(record.evidence.action, undefined);
    await assert.rejects(access(pidFile));
  } finally {
    await killChild(child);
  }
});
