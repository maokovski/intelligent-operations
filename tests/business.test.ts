import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateConfig } from "../src/config.ts";
import { diagnoseBusiness } from "../src/diagnostics/business.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const processes = { id: "a-process", target: "job", test: "launchd-running" };
const http = { id: "b-health", target: "http", test: "http-health" };
const tcp = { id: "b-port", target: "tcp", test: "tcp-connect" };
const response = { id: "c-response", target: "http", test: "http-response" };

function candidate(port: number) {
  return {
    targets: [
      { name: "job", probe: { kind: "launchd", label: "com.test.b3-job", domain: "system" } },
      { name: "http", probe: { url: `http://127.0.0.1:${port}/health?fixture=private-sample` } },
      { name: "tcp", probe: { kind: "tcp", host: "127.0.0.1", port } },
    ],
    businesses: [
      { name: "app-http", mode: "all", checks: [http, processes] },
      { name: "app-tcp", mode: "all", checks: [processes, tcp] },
      { name: "response", mode: "any", checks: [response, http] },
    ],
  };
}

test("business composition runs two declarations on the same runtime and short-circuits on evidence", async (t) => {
  let requests = 0;
  let connections = 0;
  let launchdReads = 0;
  let state = "running";
  let responseStatus = 200;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(responseStatus).end("fixture");
  });
  server.on("connection", () => { connections++; });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const port = (server.address() as AddressInfo).port;
  const input = candidate(port);
  const config = validateConfig(input);
  const execute = (name: string) => {
    const business = config.businesses?.find((entry) => entry.name === name);
    assert.ok(business);
    return diagnoseBusiness(business, config.targets, { launchd: {
      commandRunner: async (argv, { signal }) => {
        assert.deepEqual(argv, ["launchctl", "print", "system/com.test.b3-job"]);
        assert.ok(signal);
        launchdReads++;
        return { exitCode: 0, signal: null, stdout: `state = ${state}`, stderr: "", timedOut: false, aborted: false };
      },
    } });
  };

  const app = await execute("app-http");
  assert.equal(app.verdict, "healthy");
  assert.deepEqual(app.steps.map(({ id }) => id), ["read:job", "a-process", "read:http", "b-health"]);
  assert.equal(requests, 1);
  const priorConnections = connections;
  const listener = await execute("app-tcp");
  assert.equal(listener.verdict, "healthy");
  assert.deepEqual(listener.steps.map(({ id }) => id), ["read:job", "a-process", "read:tcp", "b-port"]);
  assert.equal(connections, priorConnections + 1);
  assert.equal(requests, 1);
  assert.equal(launchdReads, 2);
  assert.notEqual(app.checks[0]?.evidenceId, listener.checks[0]?.evidenceId);

  state = "waiting";
  const stopped = await execute("app-http");
  assert.equal(stopped.verdict, "unhealthy");
  assert.deepEqual(stopped.checks.map(({ verdict }) => verdict), ["unhealthy", "not-evaluated"]);
  assert.equal(requests, 1);

  state = "";
  const unknown = await execute("app-http");
  assert.equal(unknown.verdict, "indeterminate");
  assert.deepEqual(unknown.checks.map(({ verdict }) => verdict), ["indeterminate", "healthy"]);
  assert.equal(requests, 2);

  responseStatus = 503;
  const dir = await mkdtemp(join(tmpdir(), "ioa-business-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "targets.json");
  const stateDir = join(dir, "state");
  await writeFile(path, JSON.stringify(input));
  const { stdout } = await exec(process.execPath, [cli, "diagnose", "-c", path, "--business", "response"], {
    env: { ...process.env, IOA_STATE_DIR: stateDir },
  });
  assert.doesNotMatch(stdout, /private-sample/);
  const report = JSON.parse(stdout) as Awaited<ReturnType<typeof diagnoseBusiness>>;
  assert.equal(report.verdict, "healthy");
  assert.deepEqual(report.steps.map(({ id }) => id), ["read:http", "b-health", "c-response"]);
  assert.deepEqual(report.checks.map(({ verdict }) => verdict), ["unhealthy", "healthy"]);
  assert.ok(report.checks[0]?.evidenceId);
  assert.equal(report.checks[0]?.evidenceId, report.checks[1]?.evidenceId);
  assert.equal(requests, 3);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
});

test("business validation rejects invalid bindings before the CLI probes a target", async (t) => {
  const input = candidate(9);
  const business = { name: "invalid", mode: "all", checks: [http] };
  for (const [checks, error] of [
    [[http, http], /unique check ID/],
    [[{ ...http, target: "missing" }], /registered target/],
    [[{ ...http, test: "write" }], /supported business Test/],
    [[{ ...http, test: "launchd-running" }], /match the target probe kind/],
    [[{ ...http, timeoutMs: 1 }], /unknown field/],
    [Array.from({ length: 9 }, (_, index) => ({ ...http, id: `test-${index}` })), /1 to 8 checks/],
  ] as const) {
    assert.throws(() => validateConfig({ ...input, businesses: [{ ...business, checks }] }), error);
  }
  const remote = { name: "remote", probe: { url: "http://example.invalid/health" } };
  assert.throws(() => validateConfig({
    targets: [remote], businesses: [{ ...business, checks: [{ ...http, target: remote.name }] }],
  }), /literal loopback IP/);

  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const local = candidate((server.address() as AddressInfo).port);
  const dir = await mkdtemp(join(tmpdir(), "ioa-invalid-business-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "targets.json");
  await writeFile(path, JSON.stringify({
    targets: local.targets, businesses: [{ ...business, checks: [http, { ...tcp, test: "launchd-running" }] }],
  }));
  await assert.rejects(exec(process.execPath, [cli, "diagnose", "-c", path, "--business", business.name]), /match the target probe kind/);
  assert.equal(requests, 0);
});
