import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readRecentIncidents } from "../src/incidents/store.ts";
import { watchTargets } from "../src/monitor/watcher.ts";
import { acquireTargetLock, initialTargetState, loadTargetState, saveTargetState } from "../src/supervisor/state.ts";
import type { IncidentRecord } from "../src/types.ts";

test("status reports an abnormal lock read-only and watch avoids repeating the same lock skip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-lock-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "targets.json");
  const stateDir = join(dir, "state-root");
  const env = { ...process.env, IOA_STATE_DIR: stateDir };
  const target = { name: "fixture", probe: { url: "http://127.0.0.1:9/health", intervalMs: 100 } };
  const config = { targets: [target] };
  await writeFile(configPath, JSON.stringify(config));
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = async (command: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      cliPath, command, "-c", configPath, "-t", target.name,
    ], { env, timeout: 5000 });
    return stdout;
  };

  assert.equal(JSON.parse(await run("status")).targets[0].lockStatus, "unlocked");
  await assert.rejects(access(stateDir), { code: "ENOENT" });

  const protectedState = {
    ...initialTargetState(target.name),
    lastUnknownAt: new Date().toISOString(),
    openIncidentId: "inc-existing",
  };
  await saveTargetState(protectedState, stateDir);
  const lock = await acquireTargetLock(target.name, stateDir);
  assert.ok(lock);
  const stateFiles = join(stateDir, "state");
  const lockFile = (await readdir(stateFiles)).find((name) => name.endsWith(".lock"));
  assert.ok(lockFile);
  const lockPath = join(stateFiles, lockFile);
  const owner = await readFile(lockPath, "utf8");
  const live = await run("status");
  assert.equal(JSON.parse(live).targets[0].lockStatus, "held");
  assert.ok(!live.includes(JSON.parse(owner).token));
  const corrupt = "{private-fixture-data";
  await writeFile(lockPath, corrupt);

  const status = await run("status");
  assert.doesNotMatch(status, /private-fixture-data/);
  const result = JSON.parse(status);
  assert.equal(result.targets[0].stateStatus, "available");
  assert.equal(result.targets[0].lockStatus, "corrupt");
  assert.equal(result.pendingAlerts.count, 0);
  assert.equal(await readFile(lockPath, "utf8"), corrupt);

  const records: IncidentRecord[] = [];
  const logged: IncidentRecord[] = [];
  await watchTargets(config, {
    stateDir,
    maxCycles: 3,
    onRecord: (record) => records.push(record),
    onIncident: (record) => logged.push(record),
    onError: (_target, error) => { throw error; },
  });
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.equal(record.outcome, "stopped");
    assert.match(record.evidence.reason ?? "", /corrupt/);
    assert.equal(record.evidence.initialProbe, undefined);
  }
  assert.deepEqual(logged, []);
  assert.deepEqual(await readRecentIncidents(stateDir), []);

  const manual = JSON.parse(await run("handle"));
  assert.equal(manual.outcome, "stopped");
  assert.match(manual.evidence.reason, /corrupt/);
  assert.deepEqual((await readRecentIncidents(stateDir)).map((record) => record.id), [manual.id]);
  assert.deepEqual(await loadTargetState(target.name, stateDir), protectedState);
});
