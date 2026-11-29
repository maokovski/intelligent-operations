import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { probe } from "../src/monitor/probe.ts";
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
