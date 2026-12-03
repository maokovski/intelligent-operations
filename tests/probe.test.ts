import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runBoundedCommand, sanitizeSummary } from "../src/monitor/probe-adapters.ts";
import {
  describeProbe, probe, readHttpEvidence, readLaunchdEvidence, readTcpEvidence,
  testHttpEvidence, testLaunchdEvidence, testTcpEvidence,
} from "../src/monitor/probe.ts";
import type { HttpEvidence, LaunchdEvidence, TargetConfig, TcpEvidence } from "../src/types.ts";
import { freePort } from "./helpers.ts";

const execFileAsync = promisify(execFile);

function targetFor(url: string): TargetConfig {
  return { name: "probe-test", probe: { url, timeoutMs: 800 } };
}

test("probe reports a healthy endpoint", async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200);
    response.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const result = await probe(targetFor(`http://127.0.0.1:${port}/health`));
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("probe treats an unexpected status as unhealthy", async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(503);
    response.end("unavailable");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const result = await probe(targetFor(`http://127.0.0.1:${port}/health`));
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP read evidence supports independent tests and rejects invalid unit inputs", async (t) => {
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests += 1;
    response.end('{"service":{"ready":true},"private":"response-only"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = { url, timeoutMs: 1000 };
  await assert.rejects(readHttpEvidence({ ...request, timeoutMs: 0 }), /timeoutMs/);
  await assert.rejects(readHttpEvidence({ ...request, url: "http://" }), /url/);
  await assert.rejects(readHttpEvidence({ ...request, method: "HEAD", readBodyForStatus: 200 }), /requires.*GET/);
  assert.equal(requests, 0);

  const evidence = await readHttpEvidence({ ...request, readBodyForStatus: 200 });
  assert.equal(evidence.received, true);
  assert.equal(evidence.status, 200);
  assert.ok(evidence.received && evidence.body.state === "complete");
  const conditions = { jsonEquals: [{ path: ["service", "ready"], equals: true }] };
  const healthy = testHttpEvidence(evidence, conditions);
  assert.equal(healthy.ok, true);
  assert.equal(healthy.at, evidence.at);
  assert.equal(healthy.latencyMs, evidence.latencyMs);
  assert.equal(testHttpEvidence(evidence, { expectedStatus: 204 }).ok, false);
  assert.doesNotMatch(JSON.stringify(healthy), /response-only|bytes/);
  assert.equal(requests, 1);

  assert.throws(() => testHttpEvidence(evidence, { expectedStatus: 900 }), /expectedStatus/);
  assert.throws(() => testHttpEvidence(evidence, { jsonEquals: [{ path: [], equals: true }] }), /jsonEquals/);
  assert.throws(() => testHttpEvidence({ ...evidence, at: "not a timestamp" }, conditions), /invalid HTTP evidence/);
  assert.throws(() => testHttpEvidence({
    ...evidence, body: { state: "complete", bytes: [] },
  } as unknown as HttpEvidence, conditions), /invalid HTTP evidence/);

  const headersOnly = await readHttpEvidence(request);
  assert.ok(headersOnly.received && headersOnly.body.state === "not-requested");
  assert.equal(testHttpEvidence(headersOnly, conditions).indeterminate, true);
});

test("HTTP JSON checks combine status and field equality without retaining response data", async (t) => {
  const secret = "fixture-private-value";
  const healthy = JSON.stringify({ order: { dish: "fried-rice", done: true }, error: null, secret });
  const server = http.createServer((request, response) => {
    if (request.url === "/unavailable") {
      response.writeHead(503);
      response.end(healthy);
      return;
    }
    const bodies: Record<string, string> = {
      "/healthy": healthy,
      "/wrong-page": `<html>${secret}</html>`,
      "/wrong-field": JSON.stringify({ order: { dish: "drinks", done: true }, error: null, secret }),
      "/wrong-type": JSON.stringify({ order: { dish: "fried-rice", done: "true" }, error: null, secret }),
      "/missing": JSON.stringify({ order: { dish: "fried-rice", done: true }, secret }),
      "/oversized": JSON.stringify({ order: { dish: "fried-rice", done: true }, error: null, padding: "a".repeat(65_536) }),
    };
    response.writeHead(200);
    response.end(bodies[request.url ?? ""]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const jsonEquals = [
    { path: ["order", "dish"], equals: "fried-rice" },
    { path: ["order", "done"], equals: true },
    { path: ["error"], equals: null },
  ];
  const check = (path: string) => probe({ name: "kitchen", probe: { url: base + path, jsonEquals } });
  assert.equal((await probe(targetFor(base + "/wrong-page"))).ok, true);
  assert.equal((await check("/healthy")).ok, true);
  for (const path of ["/wrong-page", "/wrong-field", "/wrong-type", "/missing"]) {
    const result = await check(path);
    assert.equal(result.ok, false, path);
    assert.equal(result.status, 200, path);
    assert.equal(result.indeterminate, undefined, path);
    assert.ok(!JSON.stringify(result).includes(secret), path);
  }
  const unavailable = await check("/unavailable");
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.error, undefined);
  const oversized = await check("/oversized");
  assert.equal(oversized.ok, false);
  assert.equal(oversized.indeterminate, true);
});

test("one HTTP 503 sample answers both response and health questions", async (t) => {
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests += 1;
    response.writeHead(503);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/health?token=fixture-only`;
  const evidence = await readHttpEvidence({ url, timeoutMs: 1000 });

  assert.equal(evidence.observer, "local");
  assert.ok(Number.isFinite(Date.parse(evidence.at)));
  assert.match(evidence.target, /^[a-f0-9]{64}$/);
  const health = testHttpEvidence(evidence, { expectedStatus: 200 });
  const response = testHttpEvidence(evidence, "response-received");
  assert.equal(health.verdict, "unhealthy");
  assert.equal(response.verdict, "healthy");
  assert.equal(health.evidenceId, evidence.id);
  assert.equal(response.evidenceId, evidence.id);
  assert.equal(response.status, 503);
  assert.equal(requests, 1);

  const cancelled = await readHttpEvidence({ url, timeoutMs: 1000 }, {
    signal: AbortSignal.abort(),
    fetchImpl: async () => { requests += 1; throw new Error("unexpected request"); },
  });
  assert.equal(testHttpEvidence(cancelled, "response-received").verdict, "indeterminate");
  assert.equal(requests, 1);

  const verdict = await probe(targetFor(url));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.status, 503);
  assert.doesNotMatch(JSON.stringify(verdict), /evidenceId|observer|fixture-only/);
});

test("HTTP body timeout preserves status evidence and differs from cancellation", async (t) => {
  let started: (() => void) | undefined;
  const server = http.createServer((_request, response) => {
    response.writeHead(200);
    response.write('{"ready":');
    started?.();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const target: TargetConfig = {
    name: "stalled-json",
    probe: { url, timeoutMs: 350, jsonEquals: [{ path: ["ready"], equals: true }] },
  };
  assert.equal((await probe(targetFor(url))).ok, true);
  const evidence = await readHttpEvidence({ url, timeoutMs: 350, readBodyForStatus: 200 });
  assert.ok(evidence.received);
  assert.equal(evidence.status, 200);
  assert.equal(evidence.body.state, "failed");
  assert.equal(testHttpEvidence(evidence, { expectedStatus: 200 }).ok, true);
  assert.equal(testHttpEvidence(evidence, { expectedStatus: 204 }).ok, false);
  const jsonEquals = [{ path: ["ready"], equals: true }];
  const bodyCheck = testHttpEvidence(evidence, { jsonEquals });
  assert.equal(bodyCheck.ok, false);
  assert.equal(bodyCheck.status, 200);
  assert.equal(bodyCheck.indeterminate, undefined);
  assert.match(bodyCheck.error ?? "", /JSON response timed out/);

  const timedOut = await probe(target);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.indeterminate, undefined);
  assert.match(timedOut.error ?? "", /JSON response timed out/);

  const controller = new AbortController();
  const receiving = new Promise<void>((resolve) => { started = resolve; });
  const cancelled = probe(target, { signal: controller.signal });
  await receiving;
  controller.abort();
  const result = await cancelled;
  assert.equal(result.ok, false);
  assert.equal(result.indeterminate, true);
});

test("composite probes evaluate the three-value truth table in either order and retain every check", async () => {
  const cases = [
    ["healthy", "healthy", "healthy", "healthy"],
    ["healthy", "unhealthy", "unhealthy", "healthy"],
    ["healthy", "indeterminate", "indeterminate", "healthy"],
    ["unhealthy", "unhealthy", "unhealthy", "unhealthy"],
    ["unhealthy", "indeterminate", "unhealthy", "indeterminate"],
    ["indeterminate", "indeterminate", "indeterminate", "indeterminate"],
  ] as const;
  for (const [left, right, all, any] of cases) {
    for (const mode of ["all", "any"] as const) {
      for (const ordered of [[left, right], [right, left]]) {
        let calls = 0;
        const event = await probe({
          name: "combo",
          probe: {
            kind: "composite",
            mode,
            checks: ordered.map((value, index) => ({
              id: `check-${index}`,
              probe: { url: `http://localhost/${value}?fixture-secret=hidden` },
            })),
          },
        }, {
          fetchImpl: async (url) => {
            calls += 1;
            const path = new URL(String(url)).pathname;
            if (path === "/indeterminate") throw new Error("fixture-secret=hidden");
            return new Response(null, { status: path === "/healthy" ? 200 : 503 });
          },
        });
        const expected = mode === "all" ? all : any;
        assert.equal(calls, 2);
        assert.equal(event.composite?.verdict, expected);
        assert.equal(event.ok, expected === "healthy");
        assert.equal(event.indeterminate, expected === "indeterminate" ? true : undefined);
        assert.deepEqual(event.composite?.checks.map((check) => check.verdict), ordered);
        assert.doesNotMatch(JSON.stringify(event), /fixture-secret|localhost/);
      }
    }
  }
});

test("composite probes keep HTTP evidence with its own check when checks finish out of order", { timeout: 5000 }, async () => {
  let releasePrimary!: (response: Response) => void;
  const primary = new Promise<Response>((resolve) => { releasePrimary = resolve; });
  let markBackupRead!: () => void;
  const backupRead = new Promise<void>((resolve) => { markBackupRead = resolve; });
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('{"ready":false,"private":"response-only"}'));
      controller.close();
      markBackupRead();
    },
  }, { highWaterMark: 0 });
  const running = probe({
    name: "redundant-api",
    probe: {
      kind: "composite",
      mode: "any",
      checks: [
        { id: "primary", probe: { url: "http://localhost/primary", expectedStatus: 204 } },
        {
          id: "backup",
          probe: { url: "http://localhost/backup?private=fixture", jsonEquals: [{ path: ["ready"], equals: true }] },
        },
      ],
    },
  }, {
    fetchImpl: async (url) => new URL(String(url)).pathname === "/primary"
      ? primary
      : new Response(body, { status: 200 }),
  });
  await backupRead;
  releasePrimary(new Response(null, { status: 204 }));

  const event = await running;
  assert.equal(event.ok, true);
  assert.deepEqual(event.composite?.checks.map(({ id, status, verdict }) => ({ id, status, verdict })), [
    { id: "primary", status: 204, verdict: "healthy" },
    { id: "backup", status: 200, verdict: "unhealthy" },
  ]);
  assert.doesNotMatch(JSON.stringify(event), /localhost|response-only|private=fixture/);
});

test("probe reports an error when nothing listens", async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/health`;
  const result = await probe(targetFor(url));
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.ok((result.error ?? "").length > 0);
  const evidence = await readHttpEvidence({ url, timeoutMs: 800 });
  assert.equal(testHttpEvidence(evidence, "response-received").verdict, "unhealthy");
});

test("tcp probe detects open port, closed port, and already-aborted final observation", async () => {
  const server = net.createServer((socket) => {
    socket.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const healthy = await probe({
      name: "tcp-ok",
      probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 500 },
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.kind, "tcp");

    const aborted = new AbortController();
    aborted.abort();
    const finalObs = await probe(
      { name: "tcp-final-obs", probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 500 } },
      { signal: aborted.signal },
    );
    assert.equal(finalObs.ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const closedPort = await freePort();
  const down = await probe({
    name: "tcp-down",
    probe: { kind: "tcp", host: "127.0.0.1", port: closedPort, timeoutMs: 500 },
  });
  assert.equal(down.ok, false);
  assert.equal(down.kind, "tcp");
  assert.equal(down.error, "Error: ECONNREFUSED");
  assert.ok(!down.error.includes("127.0.0.1"));

  const invalidPort = await probe({
    name: "tcp-invalid-port",
    probe: { kind: "tcp", host: "127.0.0.1", port: 70_000, timeoutMs: 500 },
  });
  assert.equal(invalidPort.ok, false);
  assert.equal(invalidPort.kind, "tcp");
  assert.ok((invalidPort.error ?? "").length > 0);
});

test("TCP reads expose connection facts independently of the three-state test", async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const endpoint = { host: "127.0.0.1", port };
  try {
    await assert.rejects(readTcpEvidence(endpoint, 0), /timeoutMs/);
    const connected = await readTcpEvidence(endpoint, 500);
    assert.equal(connected.outcome, "connected");
    assert.equal(connected.target, `127.0.0.1:${port}`);
    assert.equal(connected.observer, "local");
    const pass = testTcpEvidence(connected);
    assert.equal(pass.verdict, "healthy");
    assert.equal(pass.evidenceId, connected.id);
    assert.equal(pass.at, connected.at);

    const cancelled = await readTcpEvidence(endpoint, 500, AbortSignal.abort());
    assert.equal(cancelled.outcome, "unobserved");
    assert.equal(testTcpEvidence(cancelled).verdict, "indeterminate");
    assert.notEqual(cancelled.id, connected.id);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const refused = await readTcpEvidence(endpoint, 500);
  assert.equal(refused.outcome, "refused");
  assert.equal(testTcpEvidence(refused).verdict, "unhealthy");
});

test("standalone TCP reads reject invalid endpoints while the probe reports indeterminate", async () => {
  const endpoint = { host: "127.0.0.1", port: 80 };
  for (const host of ["", " ", "local host", "local\x00host", "local\x7fhost", "a".repeat(256)]) {
    await assert.rejects(readTcpEvidence({ ...endpoint, host }, 500), /endpoint\.host/);
  }
  for (const port of [0, 65_536, 12.5, NaN]) {
    await assert.rejects(readTcpEvidence({ ...endpoint, port }, 500), /endpoint\.port/);
  }
  const result = await probe({ name: "invalid-host", probe: { ...endpoint, kind: "tcp", host: "" } });
  assert.equal(result.ok, false);
  assert.equal(result.indeterminate, true);
});

test("TCP Test rejects malformed evidence instead of producing a verdict", async () => {
  const sample = await readTcpEvidence({ host: "127.0.0.1", port: 80 }, 500, AbortSignal.abort());
  for (const bad of [{}, { ...sample, kind: "launchd" }, { ...sample, id: undefined },
    { ...sample, outcome: "unknown" }, { ...sample, error: undefined }]) {
    assert.throws(() => testTcpEvidence(bad as TcpEvidence), /invalid TCP evidence/);
  }
  assert.equal(testTcpEvidence(sample).verdict, "indeterminate");
});

test("dns probe resolves via injected lookup, handles failure and timeout, and checks localhost", async () => {
  const okRes = await probe(
    { name: "dns-ok", probe: { kind: "dns", hostname: "example.invalid", family: 4, timeoutMs: 500 } },
    {
      dnsLookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
    },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.kind, "dns");
  assert.equal(okRes.summary, "resolved 1 record(s)");

  const emptyRes = await probe(
    { name: "dns-empty", probe: { kind: "dns", hostname: "example.invalid", timeoutMs: 500 } },
    {
      dnsLookupImpl: async () => [],
    },
  );
  assert.equal(emptyRes.ok, false);

  const timeoutRes = await probe(
    { name: "dns-timeout", probe: { kind: "dns", hostname: "example.invalid", timeoutMs: 30 } },
    {
      dnsLookupImpl: () => new Promise(() => undefined),
    },
  );
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error ?? "", /timed out/);

  const localhostRes = await probe({
    name: "dns-localhost",
    probe: { kind: "dns", hostname: "localhost", timeoutMs: 1000 },
  });
  assert.equal(localhostRes.ok, true);
});

test("launchd probe parses running, waiting, and unloaded states cleanly", async () => {
  const target: TargetConfig = {
    name: "launchd-svc",
    probe: { kind: "launchd", label: "com.test.svc", domain: "gui/501", requireRunning: true },
  };

  const running = await probe(target, {
    platform: "darwin",
    commandRunner: async (argv) => {
      assert.deepEqual(argv, ["launchctl", "print", "gui/501/com.test.svc"]);
      return {
        exitCode: 0,
        signal: null,
        stdout: "gui/501/com.test.svc = {\n\tstate = running\n\tpid = 4242\n}\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    },
  });
  assert.equal(running.ok, true);
  assert.equal(running.kind, "launchd");
  assert.equal(running.summary, "state=running pid=4242");

  const waitingStrict = await probe(target, {
    platform: "darwin",
    commandRunner: async () => ({
      exitCode: 0,
      signal: null,
      stdout: "gui/501/com.test.svc = {\n\tstate = waiting\n}\n",
      stderr: "",
      timedOut: false,
      aborted: false,
    }),
  });
  assert.equal(waitingStrict.ok, false);
  assert.match(waitingStrict.error ?? "", /waiting/);

  const waitingAllowed = await probe(
    {
      name: "launchd-loaded",
      probe: { kind: "launchd", label: "com.test.svc", domain: "gui/501", requireRunning: false },
    },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "gui/501/com.test.svc = {\n\tstate = waiting\n}\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    },
  );
  assert.equal(waitingAllowed.ok, true);

  const notLoaded = await probe(target, {
    platform: "darwin",
    commandRunner: async () => ({
      exitCode: 113,
      signal: null,
      stdout: "",
      stderr: "Could not find service \"com.test.svc\" in domain for port",
      timedOut: false,
      aborted: false,
    }),
  });
  assert.equal(notLoaded.ok, false);
  assert.equal(notLoaded.status, 113);
});

test("interface probe checks status/ipv4 without leaking raw IP or MAC addresses", async () => {
  const ifaceStdout = [
    "en1: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500",
    "\tether aa:bb:cc:dd:ee:ff",
    "\tinet 192.0.2.42 netmask 0xffffff00 broadcast 192.0.2.255",
    "\tstatus: active",
  ].join("\n");

  const active = await probe(
    { name: "nic", probe: { kind: "interface", interface: "en1", requireIpv4: true } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: ifaceStdout,
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    },
  );
  assert.equal(active.ok, true);
  assert.equal(active.kind, "interface");
  assert.equal(active.summary, "up,running,status=active,ipv4=present");
  assert.ok(!JSON.stringify(active).includes("192.0.2.42"));
  assert.ok(!JSON.stringify(active).includes("aa:bb:cc:dd:ee:ff"));

  const inactive = await probe(
    { name: "nic", probe: { kind: "interface", interface: "en1", requireIpv4: false } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "en1: flags=8863<UP,BROADCAST,SMART,RUNNING> mtu 1500\n\tstatus: inactive\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    },
  );
  assert.equal(inactive.ok, false);
  assert.match(inactive.error ?? "", /status=inactive/);

  const noIpWhenAllowed = await probe(
    { name: "p2p-link", probe: { kind: "interface", interface: "en5", requireIpv4: false } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "en5: flags=8863<UP,BROADCAST,SMART,RUNNING> mtu 1500\n\tstatus: active\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    },
  );
  assert.equal(noIpWhenAllowed.ok, true);
  assert.equal(noIpWhenAllowed.summary, "up,running,status=active,ipv4=absent");
});

test("the bounded command runner times out a child process", async () => {
  const result = await runBoundedCommand(
    [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    { timeoutMs: 80 },
  );
  assert.equal(result.timedOut, true);
});

test("the bounded command runner captures both output streams on normal exit", async () => {
  const result = await runBoundedCommand(
    [process.execPath, "-e", "process.stdout.write('out'); process.stderr.write('err')"],
    { timeoutMs: 2000 },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "out");
  assert.equal(result.stderr, "err");
});

test("the bounded command runner releases inherited pipes after forced shutdown", {
  skip: process.platform === "win32",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-probe-pipes-"));
  const releaseFile = join(dir, "release");
  const readyFile = join(dir, "ready");
  const adapter = new URL("../src/monitor/probe-adapters.ts", import.meta.url);

  // Keep both pipe writers alive in an independent process until the test releases them.
  const pipeHolder = `
    const { existsSync, writeFileSync } = require("node:fs");
    const poll = setInterval(() => {
      if (existsSync(process.argv[1])) clearInterval(poll);
    }, 25);
    setTimeout(() => clearInterval(poll), 10000).unref();
    writeFileSync(process.argv[2], "");
  `;
  const command = `
    const { spawn } = require("node:child_process");
    const holder = spawn(process.execPath, ["-e", ${JSON.stringify(pipeHolder)}, ...process.argv.slice(1)], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    holder.unref();
    setInterval(() => {}, 1000);
  `;
  const runner = `
    import { existsSync } from "node:fs";
    import { runBoundedCommand } from ${JSON.stringify(adapter.href)};
    const [releaseFile, readyFile] = process.argv.slice(1);
    const controller = new AbortController();
    const poll = setInterval(() => {
      if (existsSync(readyFile)) {
        clearInterval(poll);
        controller.abort();
      }
    }, 25);
    const result = await runBoundedCommand(
      [process.execPath, "-e", ${JSON.stringify(command)}, releaseFile, readyFile],
      { timeoutMs: 2500, signal: controller.signal },
    );
    clearInterval(poll);
    console.log(result.aborted);
  `;

  try {
    const result = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", runner, releaseFile, readyFile],
      { timeout: 5000 },
    );
    assert.equal(result.stdout.trim(), "true");
  } finally {
    await writeFile(releaseFile, "");
  }
});

test("command probes reject unlisted argv before starting a process", async () => {
  for (const argv of [[process.execPath, "--version"], ["/usr/sbin/scutil", "--proxy"]]) {
    const result = await probe(
      { name: "unlisted-command", probe: { kind: "command", argv } },
      { commandRunner: async () => assert.fail("unlisted argv reached the runner") },
    );
    assert.equal(result.ok, false);
    assert.equal(result.kind, "command");
  }
});

test("command probes match internally and do not expose process output", async () => {
  const target: TargetConfig = {
    name: "dns-settings",
    probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], matchStdout: "resolver" },
  };
  const options = {
    commandRunner: async (argv: readonly string[]) => {
      assert.deepEqual(argv, ["/usr/sbin/scutil", "--dns"]);
      return {
        exitCode: 0,
        signal: null,
        stdout: "resolver #1 nameserver: 192.0.2.53",
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    },
  };

  const result = await probe(target, options);
  assert.equal(result.ok, true);
  assert.equal(result.kind, "command");
  assert.equal(result.status, 0);
  assert.equal(result.summary, undefined);

  const mismatch = await probe(
    { ...target, probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], matchStdout: "missing" } },
    options,
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 0);
  assert.match(mismatch.error ?? "", /did not match/);
  assert.equal(mismatch.summary, undefined);
});

test("command matching uses the full bounded output and reports overflow as indeterminate", async () => {
  const target: TargetConfig = {
    name: "bounded-output",
    probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], matchStdout: "TAIL_MARKER" },
  };
  const run = (bytes: number, suffix: string) => probe(target, {
    commandRunner: () => runBoundedCommand(
      [process.execPath, "-e", `process.stdout.write("x".repeat(${bytes}) + ${JSON.stringify(suffix)})`],
      { timeoutMs: 1500 },
    ),
  });
  assert.equal((await run(14_000, "TAIL_MARKER")).ok, true);
  const mismatch = await run(14_000, "");
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.indeterminate, undefined);
  const overflow = await run(70_000, "TAIL_MARKER");
  assert.equal(overflow.indeterminate, true);
  assert.match(overflow.error ?? "", /64 KiB/);
  assert.ok(!JSON.stringify(overflow).includes("TAIL_MARKER"));
});

test("describes configured probe targets", () => {
  assert.equal(describeProbe({ url: "http://127.0.0.1:80/h" }), "http://127.0.0.1:80/h");
  assert.equal(describeProbe({ kind: "http", url: "https://127.0.0.1:8443/h" }), "https://127.0.0.1:8443/h");
  assert.equal(describeProbe({ kind: "tcp", host: "127.0.0.1", port: 7890 }), "tcp://127.0.0.1:7890");
  assert.equal(describeProbe({ kind: "launchd", label: "com.a", domain: "gui/501" }), "launchd://gui/501/com.a");
  assert.equal(describeProbe({ kind: "launchd", label: "com.a" }), "launchd://com.a");
  assert.equal(describeProbe({ kind: "interface", interface: "en1" }), "interface://en1");
  assert.equal(describeProbe({ kind: "dns", hostname: "localhost" }), "dns://localhost");
  assert.equal(describeProbe({ kind: "command", argv: ["/usr/sbin/scutil", "--dns"] }), "command:/usr/sbin/scutil");
});

test("http probe honors method, expectedStatus, manual redirects, timeout, abort, and error classification", async (t) => {
  let lastMethod: string | undefined;
  let mode: "ok" | "redirect" | "stall" = "ok";
  let onStallRequest: (() => void) | undefined;
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    lastMethod = req.method;
    if (mode === "stall") {
      onStallRequest?.();
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { Location: "/other" });
      res.end();
      return;
    }
    res.writeHead(204);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const headOk = await probe({
    name: "http-head",
    probe: { kind: "http", url: `http://127.0.0.1:${port}/health`, method: "HEAD", expectedStatus: 204, timeoutMs: 500 },
  });
  assert.equal(headOk.ok, true);
  assert.equal(headOk.status, 204);
  assert.equal(lastMethod, "HEAD");

  const preAborted = new AbortController();
  preAborted.abort();
  const finalObs = await probe(
    { name: "http-final-obs", probe: { url: `http://127.0.0.1:${port}/health`, expectedStatus: 204, timeoutMs: 500 } },
    { signal: preAborted.signal },
  );
  assert.equal(finalObs.ok, true);

  mode = "redirect";
  const redirected = await probe({
    name: "http-redirect",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 500 },
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.status, 302);
  assert.equal(redirected.indeterminate, undefined);

  mode = "stall";
  const timedOut = await probe({
    name: "http-timeout",
    probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 60 },
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.indeterminate, undefined);
  assert.ok((timedOut.error ?? "").length > 0);

  const abortCtrl = new AbortController();
  onStallRequest = () => {
    onStallRequest = undefined;
    abortCtrl.abort();
  };
  const aborted = await probe(
    { name: "http-abort", probe: { url: `http://127.0.0.1:${port}/health`, timeoutMs: 2000 } },
    { signal: abortCtrl.signal },
  );
  assert.equal(aborted.ok, false);
  assert.equal(aborted.indeterminate, true);

  const econnRefused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  const aggEndpoint = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw new AggregateError([econnRefused], "all failed");
    },
  });
  assert.equal(aggEndpoint.ok, false);
  assert.equal(aggEndpoint.indeterminate, undefined);

  const aggEmpty = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw new AggregateError([], "empty");
    },
  });
  assert.equal(aggEmpty.ok, false);
  assert.equal(aggEmpty.indeterminate, true);

  const aggMixed = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw new AggregateError([econnRefused, new Error("other")], "mixed");
    },
  });
  assert.equal(aggMixed.ok, false);
  assert.equal(aggMixed.indeterminate, true);

  const causeEndpoint = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    },
  });
  assert.equal(causeEndpoint.ok, false);
  assert.equal(causeEndpoint.indeterminate, undefined);
  assert.match(causeEndpoint.error ?? "", /ECONNRESET/);

  const causeIndeterminate = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("not found"), { code: "ENOTFOUND" }) });
    },
  });
  assert.equal(causeIndeterminate.ok, false);
  assert.equal(causeIndeterminate.indeterminate, true);
  assert.match(causeIndeterminate.error ?? "", /ENOTFOUND/);

  const nonError = await probe(targetFor("http://127.0.0.1:9/health"), {
    fetchImpl: async () => {
      throw "raw\nfailure\x00text";
    },
  });
  assert.equal(nonError.ok, false);
  assert.equal(nonError.indeterminate, true);
  assert.equal(nonError.error, "raw failure text");
});

test("tcp probe handles synchronous abort as indeterminate and marks invalid port indeterminate", async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const controller = new AbortController();
  const pending = probe(
    { name: "tcp-abort", probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 2000 } },
    { signal: controller.signal },
  );
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.indeterminate, true);
  assert.equal(aborted.kind, "tcp");
  assert.equal(aborted.error, "tcp probe cancelled");

  const invalidPort = await probe({
    name: "tcp-invalid-port",
    probe: { kind: "tcp", host: "127.0.0.1", port: 70_000, timeoutMs: 500 },
  });
  assert.equal(invalidPort.ok, false);
  assert.equal(invalidPort.indeterminate, true);
});

test("dns probe distinguishes definite vs indeterminate errors, abort, non-array, and family 6", async () => {
  for (const code of ["ENOTFOUND", "ENODATA"]) {
    const res = await probe(
      { name: "dns-definite", probe: { kind: "dns", hostname: "missing.invalid", timeoutMs: 500 } },
      {
        dnsLookupImpl: async () => {
          throw Object.assign(new Error(code), { code });
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.indeterminate, undefined);
  }

  for (const err of [Object.assign(new Error("temp"), { code: "EAI_AGAIN" }), new Error("generic")]) {
    const res = await probe(
      { name: "dns-indet", probe: { kind: "dns", hostname: "temp.invalid", timeoutMs: 500 } },
      {
        dnsLookupImpl: async () => {
          throw err;
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.indeterminate, true);
  }

  const timeoutRes = await probe(
    { name: "dns-timeout", probe: { kind: "dns", hostname: "slow.invalid", timeoutMs: 25 } },
    { dnsLookupImpl: () => new Promise(() => undefined) },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.indeterminate, true);

  const abortCtrl = new AbortController();
  const abortPending = probe(
    { name: "dns-abort", probe: { kind: "dns", hostname: "abort.invalid", timeoutMs: 2000 } },
    { signal: abortCtrl.signal, dnsLookupImpl: () => new Promise(() => undefined) },
  );
  abortCtrl.abort();
  const aborted = await abortPending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.indeterminate, true);
  assert.match(aborted.error ?? "", /cancelled/);

  const nonArray = await probe(
    { name: "dns-nonarray", probe: { kind: "dns", hostname: "bad.invalid", timeoutMs: 500 } },
    { dnsLookupImpl: (async () => "bad" as unknown as Array<{ address: string; family: number }>) },
  );
  assert.equal(nonArray.ok, false);
  assert.equal(nonArray.indeterminate, true);

  let seenFamily: number | undefined;
  const family6 = await probe(
    { name: "dns-v6", probe: { kind: "dns", hostname: "localhost", family: 6, timeoutMs: 500 } },
    {
      dnsLookupImpl: async (_host, opts) => {
        seenFamily = opts.family;
        return [{ address: "::1", family: 6 }];
      },
    },
  );
  assert.equal(family6.ok, true);
  assert.equal(seenFamily, 6);
});

test("launchd probe handles platform guard, default domain, parser variants, and runner failures", async () => {
  const nonDarwin = await probe(
    { name: "launchd-linux", probe: { kind: "launchd", label: "com.test.svc" } },
    { platform: "linux" },
  );
  assert.equal(nonDarwin.ok, false);
  assert.equal(nonDarwin.indeterminate, true);
  assert.match(nonDarwin.error ?? "", /only supported on darwin/);

  let seenArgv: readonly string[] = [];
  const defaultDomain = await probe(
    { name: "launchd-default-domain", probe: { kind: "launchd", label: "com.test.svc" } },
    {
      platform: "darwin",
      commandRunner: async (argv) => {
        seenArgv = argv;
        return {
          exitCode: 0, signal: null, stdout: "\tpid = 4242\n", stderr: "", timedOut: false, aborted: false,
        };
      },
    },
  );
  const expectedDomain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "system";
  assert.deepEqual(seenArgv, ["launchctl", "print", `${expectedDomain}/com.test.svc`]);
  assert.equal(defaultDomain.ok, true);

  const pidZero = await probe(
    { name: "launchd-pid0", probe: { kind: "launchd", label: "com.test.svc", domain: "system", requireRunning: true } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "\tpid = 0\n", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(pidZero.ok, false);
  assert.equal(pidZero.indeterminate, undefined);

  const missingStateAndPid = await probe(
    { name: "launchd-empty", probe: { kind: "launchd", label: "com.test.svc", domain: "system" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "no fields here", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(missingStateAndPid.ok, false);
  assert.equal(missingStateAndPid.indeterminate, true);

  for (const runResult of [
    { exitCode: 1, signal: null, stdout: "", stderr: "permission denied", timedOut: false, aborted: false },
    { exitCode: 113, signal: null, stdout: "", stderr: "unrelated error", timedOut: false, aborted: false },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: true, aborted: false },
    { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false, outputOverflow: true as const },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false, spawnError: "ENOENT" },
    { exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", timedOut: false, aborted: false },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false },
  ]) {
    const res = await probe(
      { name: "launchd-fail", probe: { kind: "launchd", label: "com.test.svc", domain: "system" } },
      { platform: "darwin", commandRunner: async () => runResult },
    );
    assert.equal(res.ok, false);
    assert.equal(res.indeterminate, true);
  }
});

test("launchd reads once for loaded and running criteria and keeps read failures unknown", async () => {
  const service = { label: "com.test.fixture", domain: "system" };
  let reads = 0;
  const options = {
    platform: "darwin" as const,
    commandRunner: async (argv: readonly string[]) => {
      reads += 1;
      assert.deepEqual(argv, ["launchctl", "print", "system/com.test.fixture"]);
      return {
        exitCode: 0, signal: null, stdout: "state = waiting\nprivate fixture output",
        stderr: "", timedOut: false, aborted: false,
      };
    },
  };
  const waiting = await readLaunchdEvidence(service, 500, options);
  assert.equal(waiting.outcome, "loaded");
  assert.equal(waiting.target, "system/com.test.fixture");
  const running = testLaunchdEvidence(waiting);
  const loaded = testLaunchdEvidence(waiting, false);
  assert.equal(running.verdict, "unhealthy");
  assert.equal(loaded.verdict, "healthy");
  assert.equal(loaded.evidenceId, waiting.id);
  assert.doesNotMatch(JSON.stringify(waiting), /private fixture output/);

  const cancelled = await readLaunchdEvidence(service, 500, { ...options, signal: AbortSignal.abort() });
  assert.equal(cancelled.outcome, "unobserved");
  assert.equal(testLaunchdEvidence(cancelled, false).verdict, "indeterminate");
  await assert.rejects(readLaunchdEvidence({ ...service, label: "" }, 500, options), /label/);
  await assert.rejects(readLaunchdEvidence(service, 0, options), /timeoutMs/);
  assert.equal(reads, 1);

  const unavailable = await readLaunchdEvidence(service, 500, {
    commandRunner: async () => ({
      exitCode: 1, signal: null, stdout: "", stderr: "permission denied", timedOut: false, aborted: false,
    }),
  });
  assert.equal(unavailable.outcome, "unobserved");
  assert.equal(testLaunchdEvidence(unavailable).verdict, "indeterminate");
});

test("launchd Test distinguishes malformed input from incomplete observations", async () => {
  const sample = await readLaunchdEvidence({ label: "com.test.fixture", domain: "system" }, 500, {
    commandRunner: async () => ({
      exitCode: 0, signal: null, stdout: "state = \npid = 42x\n", stderr: "", timedOut: false, aborted: false,
    }),
  });
  assert.equal(sample.outcome, "loaded");
  assert.equal(testLaunchdEvidence(sample).verdict, "indeterminate");
  assert.equal(testLaunchdEvidence(sample, false).verdict, "healthy");
  for (const bad of [{}, { ...sample, kind: "tcp" }, { ...sample, id: undefined },
    { ...sample, outcome: "unknown" }, { ...sample, outcome: "missing" },
    { ...sample, state: 0 }, { ...sample, pid: -1 }, { ...sample, outcome: "unobserved" }]) {
    assert.throws(() => testLaunchdEvidence(bad as LaunchdEvidence), /invalid launchd evidence/);
  }
  assert.throws(() => testLaunchdEvidence(sample, "false" as unknown as boolean), /requireRunning/);
});

test("interface probe handles darwin ifconfig edge cases and non-darwin networkInterfaces fallback", async () => {
  const notFound = await probe(
    { name: "if-missing", probe: { kind: "interface", interface: "en9" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 1, signal: null, stdout: "", stderr: "ifconfig: interface en9 does not exist", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(notFound.ok, false);
  assert.equal(notFound.indeterminate, undefined);
  assert.equal(notFound.error, "interface not found");

  const unexpectedErr = await probe(
    { name: "if-err", probe: { kind: "interface", interface: "en1" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 2, signal: null, stdout: "", stderr: "unknown failure", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(unexpectedErr.ok, false);
  assert.equal(unexpectedErr.indeterminate, true);

  const noFlags = await probe(
    { name: "if-noflags", probe: { kind: "interface", interface: "en1" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "invalid output", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(noFlags.ok, false);
  assert.equal(noFlags.indeterminate, true);

  const downIface = await probe(
    { name: "if-down", probe: { kind: "interface", interface: "en1" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "en1: flags=8802<BROADCAST> mtu 1500\n", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(downIface.ok, false);
  assert.equal(downIface.indeterminate, undefined);
  assert.match(downIface.summary ?? "", /down,not-running/);

  const loopback = await probe(
    { name: "if-lo", probe: { kind: "interface", interface: "lo0" } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384\n", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(loopback.ok, true);

  const missingIpv4 = await probe(
    { name: "if-no-v4", probe: { kind: "interface", interface: "en1", requireIpv4: true } },
    {
      platform: "darwin",
      commandRunner: async () => ({
        exitCode: 0, signal: null, stdout: "en1: flags=8863<UP,RUNNING> mtu 1500\n\tstatus: active\n", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(missingIpv4.ok, false);
  assert.equal(missingIpv4.indeterminate, undefined);
  assert.equal(missingIpv4.error, "interface has no IPv4 address");

  const linuxMissing = await probe(
    { name: "if-linux-missing", probe: { kind: "interface", interface: "eth0" } },
    { platform: "linux", networkInterfacesImpl: () => ({}) },
  );
  assert.equal(linuxMissing.ok, false);
  assert.equal(linuxMissing.indeterminate, undefined);

  const linuxV4 = await probe(
    { name: "if-linux-v4", probe: { kind: "interface", interface: "eth0", requireIpv4: true } },
    {
      platform: "linux",
      networkInterfacesImpl: () => ({
        eth0: [{ address: "192.0.2.10", family: 4, internal: false }],
      }),
    },
  );
  assert.equal(linuxV4.ok, true);
  assert.equal(linuxV4.summary, "up,ipv4=present");

  const linuxV6OnlyAllowed = await probe(
    { name: "if-linux-v6", probe: { kind: "interface", interface: "eth0", requireIpv4: false } },
    {
      platform: "linux",
      networkInterfacesImpl: () => ({
        eth0: [{ address: "fe80::1", family: "IPv6", internal: false }],
      }),
    },
  );
  assert.equal(linuxV6OnlyAllowed.ok, true);
  assert.equal(linuxV6OnlyAllowed.summary, "up,ipv4=absent");

  const linuxV6OnlyRequired = await probe(
    { name: "if-linux-v6-req", probe: { kind: "interface", interface: "eth0", requireIpv4: true } },
    {
      platform: "linux",
      networkInterfacesImpl: () => ({
        eth0: [{ address: "fe80::1", family: "IPv6", internal: false }],
      }),
    },
  );
  assert.equal(linuxV6OnlyRequired.ok, false);
  assert.equal(linuxV6OnlyRequired.error, "interface has no IPv4 address");
});

test("command probe, runBoundedCommand, and sanitizeSummary handle edge cases", async () => {
  const exitMismatch = await probe(
    { name: "cmd-exit-mismatch", probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"] } },
    {
      commandRunner: async () => ({
        exitCode: 2, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(exitMismatch.ok, false);
  assert.equal(exitMismatch.indeterminate, undefined);
  assert.equal(exitMismatch.status, 2);

  const customExitOk = await probe(
    { name: "cmd-exit-2", probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], expectedExitCode: 2 } },
    {
      commandRunner: async () => ({
        exitCode: 2, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false,
      }),
    },
  );
  assert.equal(customExitOk.ok, true);
  assert.equal(customExitOk.status, 2);

  for (const runResult of [
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: true, aborted: false },
    { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false, spawnError: "ENOENT" },
    { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, aborted: false },
  ]) {
    const res = await probe(
      { name: "cmd-indet", probe: { kind: "command", argv: ["/usr/sbin/scutil", "--dns"] } },
      { commandRunner: async () => runResult },
    );
    assert.equal(res.ok, false);
    assert.equal(res.indeterminate, true);
  }

  for (const emptyArgv of [[], ["   "]] as const) {
    const emptyRes = await runBoundedCommand(emptyArgv, { timeoutMs: 500 });
    assert.equal(emptyRes.spawnError, "empty command argv");
  }

  const preAborted = new AbortController();
  preAborted.abort();
  const abortedRes = await runBoundedCommand([process.execPath, "--version"], {
    timeoutMs: 500,
    signal: preAborted.signal,
  });
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.exitCode, null);

  const missingExe = await runBoundedCommand(["/nonexistent/ioa-probe-missing-bin"], { timeoutMs: 500 });
  assert.equal(missingExe.exitCode, null);
  assert.ok((missingExe.spawnError ?? "").length > 0);

  const stderrOverflow = await runBoundedCommand(
    [process.execPath, "-e", "process.stderr.write('e'.repeat(70_000))"],
    { timeoutMs: 2000 },
  );
  assert.equal(stderrOverflow.outputOverflow, true);

  assert.equal(sanitizeSummary("  hello\x00\n\tworld\x7f  "), "hello world");
  assert.equal(sanitizeSummary("abcdefghij", 7), "abcd...");
});
