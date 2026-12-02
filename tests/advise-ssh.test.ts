import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../src/advise-ssh.ts", import.meta.url));
const peer = { id: "peer-ssh-tcp", observer: "peer", kind: "tcp" };
const local = { id: "local-ssh-tcp", observer: "target", kind: "tcp" };
const tailnet = { id: "local-tailnet-service", observer: "target", kind: "launchd" };

function report(at = new Date().toISOString()) {
  return {
    schemaVersion: 1, goal: "ssh-reachability", verdict: "unhealthy", generatedAt: at,
    observations: [
      { ...peer, verdict: "unhealthy", freshness: "fresh", observedAt: at },
      { ...local, verdict: "indeterminate", freshness: "missing", observedAt: null },
      { ...tailnet, verdict: "indeterminate", freshness: "missing", observedAt: null },
    ],
    nextChecks: [{ ...local, reason: "compare-local-ssh-listener" }, { ...tailnet, reason: "check-local-tailnet-service" }],
  };
}

function reply(content: string | null) {
  return { done: true, done_reason: "stop", message: { role: "assistant", content: JSON.stringify({ checkId: content }) } };
}

async function advise(path: string, port: number, options: readonly string[] = [], proxyPort = port) {
  const proxy = `http://127.0.0.1:${proxyPort}`;
  try {
    const { stdout, stderr } = await exec(
      process.execPath, [script, "--report", path, "--port", String(port), ...options],
      { env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" } },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

test("SSH advisor limits local requests to fixed report facts and a validated candidate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-advisor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "report.json");
  const here = report();
  const privateText = "private:evidence-with-credentials/and/log-data";
  await writeFile(path, JSON.stringify({
    ...here, raw: privateText,
    observations: here.observations.map((entry) => ({ ...entry, raw: privateText })),
    nextChecks: here.nextChecks.map((entry) => ({ ...entry, reason: privateText })),
  }));

  let proxyRequests = 0;
  const proxy = createServer((_req, res) => { proxyRequests++; res.end(); }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress === "object");
  t.after(() => proxy.close());

  const calls: { url: string | undefined; method: string | undefined; body: string }[] = [];
  let status: unknown = { cloud: { disabled: true } };
  let show: unknown = { details: { format: "gguf" } };
  let chat: unknown = reply(local.id);
  let mode: "normal" | "redirect" | "stall" | "oversized" = "normal";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    calls.push({ url: req.url, method: req.method, body });
    if (mode === "redirect") {
      res.writeHead(307, { location: `http://127.0.0.1:${proxyAddress.port}/redirect` }).end();
    } else if (mode === "stall") {
      res.writeHead(200).flushHeaders();
      res.write('{"details":');
    } else if (mode === "oversized" && req.url === "/api/chat") {
      res.write("x".repeat(16 * 1024 + 1));
      res.end();
    } else {
      res.end(JSON.stringify(req.url === "/api/status" ? status : req.url === "/api/show" ? show : chat));
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const run = (opts: readonly string[] = []) => advise(path, addr.port, opts, proxyAddress.port);
  const check = async (code: number, reason: string) => {
    const result = await run();
    assert.equal(result.code, code);
    assert.equal(JSON.parse(result.stdout).reason, reason);
    assert.equal(result.stderr, "");
  };

  await t.test("only the enum projection leaves the process", async () => {
    const result = await run();
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      schemaVersion: 1, goal: "ssh-reachability", decision: "check", check: local, reason: "model_selected",
    });
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      ["GET", "/api/status"], ["POST", "/api/show"], ["POST", "/api/chat"],
    ]);
    assert.equal(calls[0]!.body, "");
    const localModel = "qwen3.5:4b-q4_K_M:local";
    assert.deepEqual(JSON.parse(calls[1]!.body), { model: localModel });
    const request = JSON.parse(calls[2]!.body);
    assert.equal(request.model, localModel);
    assert.equal(request.keep_alive, undefined);
    assert.equal(request.tools, undefined);
    assert.deepEqual(request.format.properties.checkId.enum, [null, local.id, tailnet.id]);
    assert.ok(!calls[2]!.body.includes(privateText) && !calls[2]!.body.includes(here.generatedAt));
    assert.deepEqual(JSON.parse(request.messages[1].content), {
      observations: here.observations.map(({ observedAt: _at, ...entry }) => entry),
      nextChecks: [local, tailnet],
    });
    assert.equal(proxyRequests, 0);
  });

  await t.test("unknown choices, extra fields and incomplete responses stop", async () => {
    for (const value of [
      reply(peer.id),
      { ...reply(local.id), done_reason: "length" },
      { ...reply(local.id), message: { role: "assistant", content: '{"checkId":null,"command":"ignored"}' } },
      { ...reply(local.id), message: { ...reply(local.id).message, tool_calls: [{}] } },
    ]) {
      chat = value;
      await check(1, "invalid_ollama_response");
    }
    chat = reply(null);
    await check(0, "model_stopped");
  });

  await t.test("cloud metadata and redirects stop before evidence is sent", async () => {
    calls.length = 0;
    status = { cloud: { disabled: false } };
    await check(1, "ollama_locality_unverified");
    assert.deepEqual(calls.map(({ url }) => url), ["/api/status"]);
    calls.length = 0;
    status = { cloud: { disabled: true } };
    show = { details: { format: "gguf" }, remote_model: "cloud-alias" };
    await check(1, "model_not_local");
    assert.deepEqual(calls.map(({ url }) => url), ["/api/status", "/api/show"]);
    show = { details: { format: "gguf" } };
    mode = "redirect";
    await check(1, "ollama_unavailable");
    assert.equal(proxyRequests, 0);
  });

  await t.test("an incomplete HTTP body and a large response are bounded", async () => {
    mode = "oversized";
    await check(1, "invalid_ollama_response");
    mode = "stall";
    const result = await run(["--timeout", "100"]);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).reason, "ollama_timeout");
    mode = "normal";
  });

  await t.test("healthy or expired reports never run inference", async () => {
    calls.length = 0;
    await writeFile(path, JSON.stringify({
      ...here, verdict: "healthy", nextChecks: [],
      observations: [{ ...here.observations[0], verdict: "healthy" }, ...here.observations.slice(1)],
    }));
    await check(0, "already_reachable");
    await writeFile(path, JSON.stringify(report(new Date(Date.now() - 6 * 60_000).toISOString())));
    await check(0, "refresh_report");
    assert.equal(calls.length, 0);
  });

  await t.test("mismatched candidates, oversized files and unexpected arguments fail early", async () => {
    for (const data of [
      JSON.stringify({ ...here, nextChecks: [{ ...local, observer: "peer" }] }),
      JSON.stringify({ ...here, nextChecks: [peer] }),
      " ".repeat(16 * 1024 + 1),
    ]) {
      await writeFile(path, data);
      assert.equal((await run()).code, 2);
    }
    assert.equal((await run(["--model", "example:cloud"])).code, 2);
    assert.equal((await run(["--port", "https://example.invalid"])).code, 2);
    assert.equal(calls.length, 0);
  });
});
