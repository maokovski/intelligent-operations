import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { diagnoseSsh } from "../src/diagnostics/ssh.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);
const peer = {
  schemaVersion: 1,
  caseId: randomUUID(),
  id: "peer-ssh-tcp",
  observer: "peer",
  kind: "tcp",
  verdict: "unhealthy",
  observedAt: "",
};
const local = { ...peer, id: "local-ssh-tcp", observer: "target", verdict: "healthy" };
const tailnet = { ...local, id: "local-tailnet-service", kind: "launchd" };

test("SSH diagnosis uses peer evidence for reachability and recommends only inconclusive checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-ssh-report-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function save(name: string, sample: typeof peer, ageMs = 0) {
    const file = join(dir, name);
    await writeFile(file, JSON.stringify({ ...sample, observedAt: new Date(Date.now() - ageMs).toISOString() }));
    return file;
  }
  const localFile = await save("local.json", local);
  const reportWithoutPeer = await diagnoseSsh([localFile]);
  assert.equal(reportWithoutPeer.verdict, "indeterminate");
  assert.equal(reportWithoutPeer.observations[0]?.freshness, "missing");
  assert.deepEqual(reportWithoutPeer.nextChecks.map(({ id }) => id), [peer.id]);

  const old = await save("old.json", peer, 301_000);
  const future = await save("future.json", peer, -60_000);
  const uncertain = await save("uncertain.json", { ...peer, verdict: "indeterminate" });
  for (const [file, freshness] of [[old, "stale"], [future, "future"], [uncertain, "fresh"]] as const) {
    const report = await diagnoseSsh([file, localFile]);
    assert.equal(report.verdict, "indeterminate");
    assert.equal(report.observations[0]?.freshness, freshness);
    assert.deepEqual(report.nextChecks.map(({ id }) => id), [peer.id]);
  }

  const peerFailure = await save("peer.json", peer);
  const noLocal = await diagnoseSsh([peerFailure]);
  assert.equal(noLocal.verdict, "unhealthy");
  assert.deepEqual(noLocal.nextChecks.map(({ id }) => id), [local.id, tailnet.id]);
  const partial = await diagnoseSsh([peerFailure, localFile]);
  assert.deepEqual(partial.nextChecks.map(({ id }) => id), [tailnet.id]);
  const tailnetFile = await save("tailnet.json", tailnet);
  assert.deepEqual((await diagnoseSsh([peerFailure, localFile, tailnetFile])).nextChecks, []);

  const mismatch = await save("other-case.json", { ...local, caseId: randomUUID() });
  await assert.rejects(diagnoseSsh([peerFailure, mismatch]), /same case ID/);
  await assert.rejects(diagnoseSsh([peerFailure, old]), /duplicate SSH check/);
  await assert.rejects(diagnoseSsh([peerFailure, old, future, localFile]), /at most three/);
  const badRole = await save("bad-role.json", { ...peer, observer: "target" });
  await assert.rejects(diagnoseSsh([badRole]), /invalid SSH evidence values/);
  const unknownField = await save("extra.json", Object.assign({}, peer, { detail: "drop this" }));
  await assert.rejects(diagnoseSsh([unknownField]), /invalid SSH evidence fields/);
  const huge = join(dir, "huge.json");
  await writeFile(huge, " ".repeat(4097));
  await assert.rejects(diagnoseSsh([huge]), /readable regular file of at most 4096 bytes/);
});

test("SSH CLI returns redacted data with real loopback TCP and leaves state untouched", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-ssh-loopback-"));
  const server = createServer((socket) => socket.end());
  t.after(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const config = join(dir, "config.json");
  const evidence = join(dir, "evidence.json");
  await writeFile(config, JSON.stringify({ targets: [{
    name: "private-target",
    probe: { kind: "tcp", host: "127.0.0.1", port: address.port },
  }] }));
  const run = (...args: string[]) => exec(process.execPath, [cliPath, ...args], {
    env: { ...process.env, IOA_STATE_DIR: join(dir, "state") },
  });
  const observe = (id: string) =>
    run("ssh-observe", "--case", peer.caseId, "--check", id, "--config", config, "--target", "private-target");
  await assert.rejects(observe(tailnet.id), /probe kind does not match/);
  const { stdout } = await observe(peer.id);
  assert.doesNotMatch(stdout, /127\.0\.0\.1|private-target|config\.json/);
  assert.equal(JSON.parse(stdout).verdict, "healthy");
  await writeFile(evidence, stdout);
  const { stdout: report } = await run("diagnose-ssh", "--evidence", evidence);
  const parsed = JSON.parse(report);
  assert.equal(parsed.goal, "ssh-reachability");
  assert.equal(parsed.verdict, "healthy");
  assert.deepEqual(parsed.nextChecks, []);
  assert.ok(!report.includes(peer.caseId));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { stdout: refused } = await observe(peer.id);
  assert.equal(JSON.parse(refused).verdict, "unhealthy");
  await writeFile(evidence, refused);
  const { stdout: failed } = await run("diagnose-ssh", "--evidence", evidence);
  assert.equal(JSON.parse(failed).verdict, "unhealthy");
  assert.deepEqual((await readdir(dir)).sort(), ["config.json", "evidence.json"]);
});
