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
import { freePort, waitFor } from "./helpers.ts";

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

test("CLI validate accepts shipped config/b3-verification.example.json without probing", async () => {
  const res = await runCli(["validate", "--config", "config/b3-verification.example.json"]);
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as { valid: boolean; targets: unknown[] };
  assert.equal(parsed.valid, true);
  assert.equal(parsed.targets.length, 3);
});

test("CLI diagnose --business verifies multi-business, one-read-multi-test, zero-extra-IO short-circuit, redaction, no-state-write, and no-write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-cli-"));
  const stateDir = join(dir, "nonexistent-state-dir");
  const recoveryMarker = join(dir, "recovery-executed.txt");
  let httpRequests = 0;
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

  const tcpServer = createTcpServer((socket) => {
    tcpConnections += 1;
    socket.end();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  const tcpPort = (tcpServer.address() as AddressInfo).port;
  const closedPort = await freePort();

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
        name: "svc-tcp-open",
        probe: { kind: "tcp", host: "127.0.0.1", port: tcpPort, timeoutMs: 1500 },
      },
      {
        name: "svc-tcp-closed",
        probe: { kind: "tcp", host: "127.0.0.1", port: closedPort, timeoutMs: 1500 },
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
          { id: "01-closed", target: "svc-tcp-closed", test: "tcp-connect" },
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
    assert.equal(allRes.stdout.includes("secretpass"), false);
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

    // 3. all short-circuit: first check fails -> 0 HTTP requests, second check not-evaluated, exit 1, no Write.
    httpRequests = 0;
    const shortRes = await runCli(
      ["diagnose", "--config", configPath, "--business", "all-short-circuit"],
      { IOA_STATE_DIR: stateDir },
    );
    assert.equal(shortRes.code, 1);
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
    await new Promise<void>((r) => tcpServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI diagnose --business handles SIGTERM cancellation cleanly with exit 2 and no remaining I/O", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-b3-cancel-"));
  let firstRequestArrived = false;
  let secondServerHit = false;
  let releasePending: (() => void) | undefined;

  const hangingServer = createHttpServer((_req, res) => {
    firstRequestArrived = true;
    releasePending = () => {
      if (!res.destroyed) res.destroy();
    };
  });
  await new Promise<void>((r) => hangingServer.listen(0, "127.0.0.1", r));
  const port1 = (hangingServer.address() as AddressInfo).port;

  const secondServer = createHttpServer((_req, res) => {
    secondServerHit = true;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => secondServer.listen(0, "127.0.0.1", r));
  const port2 = (secondServer.address() as AddressInfo).port;

  const configPath = join(dir, "cancel.json");
  await writeFile(configPath, JSON.stringify({
    targets: [
      { name: "slow-http", probe: { kind: "http", url: `http://127.0.0.1:${port1}/slow`, timeoutMs: 5000 } },
      { name: "next-http", probe: { kind: "http", url: `http://127.0.0.1:${port2}/next`, timeoutMs: 2000 } },
    ],
    businesses: [
      {
        name: "cancel-biz",
        mode: "all",
        checks: [
          { id: "01-slow", target: "slow-http", test: "http-response" },
          { id: "02-next", target: "next-http", test: "http-response" },
        ],
      },
    ],
  }));

  try {
    const child = spawn(process.execPath, [CLI_PATH, "diagnose", "--config", configPath, "--business", "cancel-biz"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });

    await waitFor(async () => firstRequestArrived);
    child.kill("SIGTERM");

    const code = await new Promise<number | null>((resolveExit) => {
      child.once("exit", (exitCode) => resolveExit(exitCode));
    });
    assert.equal(code, 2);
    const report = JSON.parse(stdout);
    assert.equal(report.verdict, "indeterminate");
    assert.equal(report.stopReason, "cancelled");
    assert.equal(secondServerHit, false);
  } finally {
    releasePending?.();
    await new Promise<void>((r) => hangingServer.close(() => r()));
    await new Promise<void>((r) => secondServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI diagnose --business performs safe read-only launchd observation on darwin without modifying services", {
  skip: process.platform !== "darwin",
}, async () => {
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
    const missingRes = await runCli(["diagnose", "--config", configPath, "--business", "missing-check"]);
    assert.equal(missingRes.code, 1);
    const missingReport = JSON.parse(missingRes.stdout);
    assert.equal(missingReport.verdict, "unhealthy");
    assert.equal(missingReport.checks[0].verdict, "unhealthy");
    assert.equal(missingReport.checks[1].verdict, "not-evaluated");

    const finderRes = await runCli(["diagnose", "--config", configPath, "--business", "finder-loaded"]);
    assert.equal(finderRes.code, 0, finderRes.stderr);
    const finderReport = JSON.parse(finderRes.stdout);
    assert.equal(finderReport.verdict, "healthy");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
