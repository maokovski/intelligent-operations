import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createOllamaChooser, OllamaChooserError } from "../src/diagnostics/ollama.ts";

const input = {
  observations: [{ id: "input-check", verdict: "indeterminate" as const }],
  candidates: ["compare-path", "verify-listener"],
};

const chat = (checkId: string | null) => ({
  done: true,
  done_reason: "stop",
  message: { role: "assistant", content: JSON.stringify({ checkId }) },
});
type Call = { method: string | undefined; url: string | undefined; body: unknown };
type Respond = (call: Call, res: ServerResponse) => boolean | void;

async function fixture(t: TestContext, respond?: Respond) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString());
    const call = { method: req.method, url: req.url, body };
    calls.push(call);
    if (respond?.(call, res)) return;
    const reply = call.url === "/api/status" ? { cloud: { disabled: true } }
      : call.url === "/api/show" ? { details: { format: "gguf" } }
      : chat("compare-path");
    res.end(JSON.stringify(reply));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { calls, port: address.port };
}

test("local chooser projects registered IDs and verdicts after locality checks", async (t) => {
  const { calls, port } = await fixture(t);
  const choose = createOllamaChooser({ port, model: "qwen3.5:4b-q4_K_M" });
  const inputWithExtraMetadata = {
    ...input,
    observations: [{ ...input.observations[0]!, message: "raw observation" }],
    note: "raw context",
  };
  assert.equal(await choose(inputWithExtraMetadata, new AbortController().signal), "compare-path");
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
    ["GET", "/api/status"], ["POST", "/api/show"], ["POST", "/api/chat"],
  ]);
  assert.equal(calls[0]?.body, undefined);
  assert.deepEqual(calls[1]?.body, { model: "qwen3.5:4b-q4_K_M:local" });
  const request = calls[2]?.body as {
    model: string;
    messages: { role: string; content: string }[];
    format: { properties: { checkId: { enum: unknown[] } } };
  };
  assert.equal(request.model, "qwen3.5:4b-q4_K_M:local");
  assert.deepEqual(JSON.parse(request.messages.find(({ role }) => role === "user")!.content), input);
  assert.deepEqual(request.format.properties.checkId.enum, [null, ...input.candidates]);
});

test("local chooser handles explicit stop and skips transport with no candidates", async (t) => {
  const { calls, port } = await fixture(t, (call, res) => {
    if (call.url !== "/api/chat") return;
    res.end(JSON.stringify(chat(null)));
    return true;
  });
  const choose = createOllamaChooser({ port });
  const signal = new AbortController().signal;
  assert.equal(await choose({ ...input, candidates: [] }, signal), null);
  assert.deepEqual(calls, []);
  assert.equal(await choose(input, signal), null);
  assert.equal(calls.length, 3);
});

test("local chooser rejects cloud or remote model metadata before sending evidence", async (t) => {
  for (const endpoint of ["/api/status", "/api/show"]) {
    await t.test(endpoint, async (scope) => {
      const { calls, port } = await fixture(scope, (call, res) => {
        if (call.url !== endpoint) return;
        res.end(JSON.stringify(endpoint === "/api/status"
          ? { cloud: { disabled: false } }
          : { details: { format: "gguf" }, remote_host: "external.test" }));
        return true;
      });
      const choose = createOllamaChooser({ port });
      await assert.rejects(choose(input, new AbortController().signal), {
        name: "OllamaChooserError", code: "locality-unverified",
      });
      assert.deepEqual(calls.map(({ url }) => url), endpoint === "/api/status"
        ? ["/api/status"] : ["/api/status", "/api/show"]);
    });
  }
});

test("local chooser rejects unregistered choices, tool calls, incomplete JSON and oversized replies", async (t) => {
  for (const reply of [
    chat("outside-catalog"),
    { ...chat("compare-path"), message: { ...chat("compare-path").message, tool_calls: [{ name: "external" }] } },
    { ...chat("compare-path"), done_reason: "length" },
    "{",
    "x".repeat(16 * 1024 + 1),
  ]) {
    const { port } = await fixture(t, (call, res) => {
      if (call.url !== "/api/chat") return;
      res.end(typeof reply === "string" ? reply : JSON.stringify(reply));
      return true;
    });
    await assert.rejects(createOllamaChooser({ port })(input, new AbortController().signal), {
      name: "OllamaChooserError", code: "invalid-response",
    });
  }
});

test("local chooser never follows redirects", async (t) => {
  const { calls, port } = await fixture(t, (call, res) => {
    if (call.url !== "/api/status") return;
    res.writeHead(302, { location: "/elsewhere" }).end();
    return true;
  });
  await assert.rejects(createOllamaChooser({ port })(input, new AbortController().signal), {
    name: "OllamaChooserError", code: "unavailable",
  });
  assert.deepEqual(calls.map(({ url }) => url), ["/api/status"]);
});

test("local chooser validates bounds before transport", async (t) => {
  const { calls, port } = await fixture(t);
  const choose = createOllamaChooser({ port });
  const signal = new AbortController().signal;
  assert.throws(() => createOllamaChooser({ port: 65_536 }), OllamaChooserError);
  assert.throws(() => createOllamaChooser({ model: "qwen:cloud" }), OllamaChooserError);
  for (const invalid of [
    { ...input, candidates: ["https://example.test"] },
    { ...input, candidates: ["compare-path", "compare-path"] },
    { ...input, candidates: Array.from({ length: 33 }, (_, index) => "check-" + index) },
    { ...input, observations: [{ id: "input-check", verdict: "raw" }] } as unknown as typeof input,
  ]) {
    await assert.rejects(choose(invalid, signal), { name: "OllamaChooserError", code: "invalid-input" });
  }
  assert.deepEqual(calls, []);
});

test("local chooser distinguishes caller cancellation from its deadline", async (t) => {
  for (const mode of ["cancelled", "timeout"]) {
    await t.test(mode, async (scope) => {
      const caller = new AbortController();
      const { port, calls } = await fixture(scope, (call) => {
        if (call.url !== "/api/status") return;
        if (mode === "cancelled") caller.abort();
        return true;
      });
      const choose = createOllamaChooser({ port, timeoutMs: mode === "timeout" ? 200 : 5000 });
      await assert.rejects(choose(input, caller.signal), { name: "OllamaChooserError", code: mode });
      assert.deepEqual(calls.map(({ url }) => url), ["/api/status"]);
    });
  }
});
