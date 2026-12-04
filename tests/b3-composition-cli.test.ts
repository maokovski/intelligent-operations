import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { waitFor } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve("src/cli.ts");

async function runCli(
  args: readonly string[],
  envExtra: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...envExtra },
      timeout: 10_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("CLI validate accepts config/b3-verification.example.json and performs zero I/O against live targets", async () => {
  const sampleRes = await runCli(["validate", "--config", "config/b3-verification.example.json"]);
  assert.equal(sampleRes.code, 0, sampleRes.stderr);
  const sampleParsed = JSON.parse(sampleRes.stdout) as { valid: boolean; targets: unknown[] };
  assert.equal(sampleParsed.valid, true);
  assert.equal(sampleParsed.targets.length, 3);

  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-validate-"));
  let httpHits = 0;
  let tcpHits = 0;
  const httpServer = createHttpServer((_req, res) => {
    httpHits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpPort = (httpServer.address() as AddressInfo).port;

  const tcpServer = createTcpServer((socket) => {
    tcpHits += 1;
    socket.end();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  const tcpPort = (tcpServer.address() as AddressInfo).port;

  const configPath = join(dir, "live-validate.json");
  await writeFile(configPath, JSON.stringify({
    targets: [
      { name: "live-http", probe: { kind: "http", url: `http://127.0.0.1:${httpPort}/health` } },
      { name: "live-tcp", probe: { kind: "tcp", host: "127.0.0.1", port: tcpPort } },
    ],
    businesses: [
      {
        name: "live-biz",
        mode: "all",
        checks: [
          { id: "01-http", target: "live-http", test: "http-health" },
          { id: "02-tcp", target: "live-tcp", test: "tcp-connect" },
        ],
      },
    ],
  }));

  try {
    const liveRes = await runCli(["validate", "--config", configPath]);
    assert.equal(liveRes.code, 0, liveRes.stderr);
    assert.equal(httpHits, 0, "validate must not probe HTTP targets");
    assert.equal(tcpHits, 0, "validate must not probe TCP targets");
  } finally {
    await new Promise<void>((r) => httpServer.close(() => r()));
    await new Promise<void>((r) => tcpServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI diagnose --business verifies multi-business, one-read-multi-test, zero-extra-IO short-circuit, redaction, no-state-write, and no-write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-cli-"));
  const stateDir = join(dir, "nonexistent-state-dir");
  const recoveryMarker = join(dir, "recovery-executed.txt");
  let httpRequests = 0;
  let failingHttpRequests = 0;
  let tcpConnections = 0;
  let httpMode: "healthy" | "bad-json" | "too-large" = "healthy";

  const httpServer = createHttpServer((_req, res) => {
    httpRequests += 1;
    if (httpMode === "healthy") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", secret: "body-secret-do-not-leak" }));
    } else if (httpMode === "bad-json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "degraded", secret: "body-secret-do-not-leak" }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", pad: "x".repeat(70_000) }));
    }
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpPort = (httpServer.address() as AddressInfo).port;

  // Deterministic unhealthy HTTP endpoint (avoids ephemeral freePort race window).
  const failingHttpServer = createHttpServer((_req, res) => {
    failingHttpRequests += 1;
    res.writeHead(503);
    res.end("unavailable");
  });
  await new Promise<void>((r) => failingHttpServer.listen(0, "127.0.0.1", r));
  const failingHttpPort = (failingHttpServer.address() as AddressInfo).port;

  const tcpServer = createTcpServer((socket) => {
    tcpConnections += 1;
    socket.end();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  const tcpPort = (tcpServer.address() as AddressInfo).port;

  const configPath = join(dir, "targets.json");
  await writeFile(configPath, JSON.stringify({
    targets: [
      {
        name: "svc-http",
        probe: {
          kind: "http",
          url: `http://127.0.0.1:${httpPort}/health?token=topsecret123`,
          expectedStatus: 200,
          jsonEquals: [{ path: ["status"], equals: "ok" }],
          timeoutMs: 1500,
        },
        recovery: {
          kind: "restart",
          allowed: true,
          executable: process.execPath,
          args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(recoveryMarker)}, 'wrote')`],
        },
      },
      {
        name: "svc-http-503",
        probe: {
          kind: "http",
          url: `http://127.0.0.1:${failingHttpPort}/fail`,
          expectedStatus: 200,
          timeoutMs: 1500,
        },
      },
      {
        name: "svc-tcp-open",
        probe: { kind: "tcp", host: "127.0.0.1", port: tcpPort, timeoutMs: 1500 },
      },
    ],
    businesses: [
      {
        name: "all-one-read-two-tests",
        mode: "all",
        checks: [
          { id: "01-resp", target: "svc-http", test: "http-response" },
          { id: "02-health", target: "svc-http", test: "http-health" },
          { id: "03-tcp", target: "svc-tcp-open", test: "tcp-connect" },
        ],
      },
      {
        name: "any-short-circuit",
        mode: "any",
        checks: [
          { id: "01-resp", target: "svc-http", test: "http-response" },
          { id: "02-tcp", target: "svc-tcp-open", test: "tcp-connect" },
        ],
      },
      {
        name: "all-short-circuit",
        mode: "all",
        checks: [
          { id: "01-fail", target: "svc-http-503", test: "http-health" },
          { id: "02-http", target: "svc-http", test: "http-health" },
        ],
      },
    ],
  }));

  try {
    // 1. One-read-two-tests + all healthy + redaction + no state write.
    httpRequests = 0;
    tcpConnections = 0;
    const allRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-one-read-two-tests"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(allRes.code, 0, allRes.stderr);
    assert.equal(httpRequests, 1, "one HTTP Read must serve both http-response and http-health");
    assert.equal(tcpConnections, 1);
    const allReport = JSON.parse(allRes.stdout);
    assert.equal(allReport.verdict, "healthy");
    assert.equal(allReport.stopReason, "goal-satisfied");
    assert.equal(allReport.checks[0].evidenceId, allReport.checks[1].evidenceId);
    assert.equal(allRes.stdout.includes("topsecret123"), false);
    assert.equal(allRes.stdout.includes("body-secret-do-not-leak"), false);
    assert.equal(existsSync(stateDir), false, "diagnose --business must not create IOA_STATE_DIR");

    // 2. any short-circuit: first check passes -> 0 TCP connections, second check not-evaluated.
    httpRequests = 0;
    tcpConnections = 0;
    const anyRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "any-short-circuit"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(anyRes.code, 0, anyRes.stderr);
    assert.equal(httpRequests, 1);
    assert.equal(tcpConnections, 0, "any short-circuit must perform zero I/O on remaining targets");
    const anyReport = JSON.parse(anyRes.stdout);
    assert.equal(anyReport.verdict, "healthy");
    assert.equal(anyReport.policyReason, "combination-decided");
    assert.equal(anyReport.checks[1].verdict, "not-evaluated");

    // 3. all short-circuit: first check fails -> 0 HTTP requests on second target, second check not-evaluated, exit 1, no Write.
    httpRequests = 0;
    failingHttpRequests = 0;
    const shortRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-short-circuit"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(shortRes.code, 1);
    assert.equal(failingHttpRequests, 1);
    assert.equal(httpRequests, 0, "all short-circuit must perform zero I/O on remaining targets");
    const shortReport = JSON.parse(shortRes.stdout);
    assert.equal(shortReport.verdict, "unhealthy");
    assert.equal(shortReport.stopReason, "policy-stopped");
    assert.equal(shortReport.policyReason, "combination-decided");
    assert.equal(shortReport.checks[1].verdict, "not-evaluated");
    assert.equal(existsSync(recoveryMarker), false, "diagnose --business must never execute Write recovery");

    // 4. Unhealthy HTTP JSON -> exit 1, no Write.
    httpMode = "bad-json";
    const unhealthyRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-one-read-two-tests"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(unhealthyRes.code, 1);
    const unhealthyReport = JSON.parse(unhealthyRes.stdout);
    assert.equal(unhealthyReport.verdict, "unhealthy");
    assert.equal(unhealthyReport.checks[0].verdict, "healthy");
    assert.equal(unhealthyReport.checks[1].verdict, "unhealthy");
    assert.equal(unhealthyReport.checks[2].verdict, "not-evaluated");
    assert.equal(existsSync(recoveryMarker), false);

    // 5. Response body > 64 KiB -> indeterminate (exit 2) for http-health, distinct from not-evaluated;
    //    meanwhile response-only business (any-short-circuit) still returns healthy (evidence isolation).
    httpMode = "too-large";
    const indetRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-one-read-two-tests"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(indetRes.code, 2);
    const indetReport = JSON.parse(indetRes.stdout);
    assert.equal(indetReport.verdict, "indeterminate");
    assert.equal(indetReport.checks[0].verdict, "healthy");
    assert.equal(indetReport.checks[1].verdict, "indeterminate");
    assert.ok(indetReport.checks[1].evidenceId);
    assert.equal(indetReport.checks[2].verdict, "healthy");

    const respOnlyRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "any-short-circuit"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(respOnlyRes.code, 0, respOnlyRes.stderr);
    const respOnlyReport = JSON.parse(respOnlyRes.stdout);
    assert.equal(respOnlyReport.verdict, "healthy");

    // 6. Proxy isolation: NODE_USE_ENV_PROXY=1 blocks HTTP business before any request.
    httpRequests = 0;
    const proxyRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-one-read-two-tests"],
      { IOA_STATE_DIR: stateDir, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9" },
    );
    assert.equal(proxyRes.code, 2);
    assert.equal(httpRequests, 0);
    const proxyReport = JSON.parse(proxyRes.stdout);
    assert.equal(proxyReport.verdict, "indeterminate");
    assert.equal(proxyReport.stopReason, "proxy-enabled");
    assert.equal(existsSync(stateDir), false);
  } finally {
    await new Promise<void>((r) => httpServer.close(() => r()));
    await new Promise<void>((r) => failingHttpServer.close(() => r()));
    await new Promise<void>((r) => tcpServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI diagnose --business SIGTERM mid-run preserves completed check evidence and prevents remaining I/O", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-cancel-"));
  let fastHits = 0;
  let slowRequestArrived = false;
  let neverHits = 0;
  let releasePending: (() => void) | undefined;

  const fastServer = createHttpServer((_req, res) => {
    fastHits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => fastServer.listen(0, "127.0.0.1", r));
  const fastPort = (fastServer.address() as AddressInfo).port;

  const hangingServer = createHttpServer((_req, res) => {
    slowRequestArrived = true;
    releasePending = () => {
      if (!res.destroyed) res.destroy();
    };
  });
  await new Promise<void>((r) => hangingServer.listen(0, "127.0.0.1", r));
  const slowPort = (hangingServer.address() as AddressInfo).port;

  const neverServer = createHttpServer((_req, res) => {
    neverHits += 1;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => neverServer.listen(0, "127.0.0.1", r));
  const neverPort = (neverServer.address() as AddressInfo).port;

  const configPath = join(dir, "cancel.json");
  await writeFile(configPath, JSON.stringify({
    targets: [
      { name: "fast-http", probe: { kind: "http", url: `http://127.0.0.1:${fastPort}/fast`, timeoutMs: 2000 } },
      { name: "slow-http", probe: { kind: "http", url: `http://127.0.0.1:${slowPort}/slow`, timeoutMs: 5000 } },
      { name: "never-http", probe: { kind: "http", url: `http://127.0.0.1:${neverPort}/never`, timeoutMs: 2000 } },
    ],
    businesses: [
      {
        name: "cancel-biz",
        mode: "all",
        checks: [
          { id: "01-fast", target: "fast-http", test: "http-response" },
          { id: "02-slow", target: "slow-http", test: "http-response" },
          { id: "03-never", target: "never-http", test: "http-response" },
        ],
      },
    ],
  }));

  const child = spawn(process.execPath, [CLI_PATH, "diagnose", "--config", configPath, "--business", "cancel-biz"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });

  try {
    await waitFor(async () => slowRequestArrived, 5000, 20);
    child.kill("SIGTERM");

    const code = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(new Error("CLI child did not exit within 5000ms after SIGTERM"));
      }, 5000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolveExit(exitCode);
      });
    });

    assert.equal(code, 2);
    assert.equal(fastHits, 1);
    assert.equal(neverHits, 0);
    const report = JSON.parse(stdout);
    assert.equal(report.verdict, "indeterminate");
    assert.equal(report.stopReason, "cancelled");
    assert.equal(report.checks[0].id, "01-fast");
    assert.equal(report.checks[0].verdict, "healthy");
    assert.ok(typeof report.checks[0].evidenceId === "string" && report.checks[0].evidenceId.length > 0);
    assert.equal(report.checks[1].verdict, "not-evaluated");
    assert.equal(report.checks[1].evidenceId, undefined);
    assert.equal(report.checks[2].verdict, "not-evaluated");
    assert.equal(report.checks[2].evidenceId, undefined);
    assert.equal(report.steps.at(-1)?.id, "read:slow-http");
    assert.equal(report.steps.at(-1)?.outcome, "interrupted");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    releasePending?.();
    fastServer.closeAllConnections?.();
    hangingServer.closeAllConnections?.();
    neverServer.closeAllConnections?.();
    await new Promise<void>((r) => fastServer.close(() => r()));
    await new Promise<void>((r) => hangingServer.close(() => r()));
    await new Promise<void>((r) => neverServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI diagnose --business performs safe read-only launchd observation on darwin without modifying services", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-launchd-"));
  const configPath = join(dir, "launchd.json");
  await writeFile(configPath, JSON.stringify({
    targets: [
      { name: "missing-job", probe: { kind: "launchd", label: "com.example.ioa-nonexistent-b3-test", timeoutMs: 2000 } },
      { name: "finder-job", probe: { kind: "launchd", label: "com.apple.Finder", timeoutMs: 2000 } },
    ],
    businesses: [
      {
        name: "missing-check",
        mode: "all",
        checks: [
          { id: "01-loaded", target: "missing-job", test: "launchd-loaded" },
          { id: "02-running", target: "missing-job", test: "launchd-running" },
        ],
      },
      {
        name: "finder-loaded",
        mode: "all",
        checks: [
          { id: "01-loaded", target: "finder-job", test: "launchd-loaded" },
        ],
      },
    ],
  }));

  try {
    await t.test("unloaded isolated label returns unhealthy without modifying services", async () => {
      const missingRes = await runCli(["diagnose", "--config", configPath, "--business", "missing-check"]);
      assert.equal(missingRes.code, 1);
      const missingReport = JSON.parse(missingRes.stdout);
      assert.equal(missingReport.verdict, "unhealthy");
      assert.equal(missingReport.checks[0].verdict, "unhealthy");
      assert.equal(missingReport.checks[1].verdict, "not-evaluated");
    });

    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    let finderAvailable = false;
    if (uid !== undefined) {
      try {
        await execFileAsync("launchctl", ["print", `gui/${uid}/com.apple.Finder`], { timeout: 2000 });
        finderAvailable = true;
      } catch {
        finderAvailable = false;
      }
    }

    await t.test("loaded Finder service in active GUI session returns healthy", {
      skip: !finderAvailable ? "no active GUI session with com.apple.Finder loaded" : false,
    }, async () => {
      const finderRes = await runCli(["diagnose", "--config", configPath, "--business", "finder-loaded"]);
      assert.equal(finderRes.code, 0, finderRes.stderr);
      const finderReport = JSON.parse(finderRes.stdout);
      assert.equal(finderReport.verdict, "healthy");
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
