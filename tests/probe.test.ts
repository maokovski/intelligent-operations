import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runBoundedCommand } from "../src/monitor/probe-adapters.ts";
import { describeProbe, probe } from "../src/monitor/probe.ts";
import type { TargetConfig } from "../src/types.ts";
import { freePort } from "./helpers.ts";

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

test("probe reports an error when nothing listens", async () => {
  const port = await freePort();
  const result = await probe(targetFor(`http://127.0.0.1:${port}/health`));
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.ok((result.error ?? "").length > 0);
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

test("describes configured probe targets", () => {
  assert.equal(describeProbe({ url: "http://127.0.0.1:80/h" }), "http://127.0.0.1:80/h");
  assert.equal(describeProbe({ kind: "tcp", host: "127.0.0.1", port: 7890 }), "tcp://127.0.0.1:7890");
  assert.equal(describeProbe({ kind: "launchd", label: "com.a", domain: "gui/501" }), "launchd://gui/501/com.a");
  assert.equal(describeProbe({ kind: "interface", interface: "en1" }), "interface://en1");
  assert.equal(describeProbe({ kind: "dns", hostname: "localhost" }), "dns://localhost");
  assert.equal(describeProbe({ kind: "command", argv: ["/usr/sbin/scutil", "--dns"] }), "command:/usr/sbin/scutil");
});
