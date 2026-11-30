import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, validateConfig } from "../src/config.ts";

test("validates guardrails defaults and bounds", () => {
  const cfg = validateConfig({
    targets: [
      {
        name: "svc",
        probe: { url: "http://127.0.0.1:8080/health" },
        guardrails: {
          confirmFailures: 2,
          cooldownMs: 0,
          maxAttempts: 3,
          windowMs: 1000,
        },
      },
    ],
  });

  assert.deepEqual(cfg.targets[0]?.guardrails, {
    confirmFailures: 2,
    cooldownMs: 0,
    maxAttempts: 3,
    windowMs: 1000,
  });

  const defaults = validateConfig({
    targets: [
      {
        name: "svc-defaults",
        probe: { url: "http://127.0.0.1:8080/health" },
        guardrails: {},
      },
    ],
  });

  assert.deepEqual(defaults.targets[0]?.guardrails, {
    confirmFailures: 1,
    cooldownMs: 0,
    maxAttempts: undefined,
    windowMs: 300_000,
  });
});

test("rejects invalid guardrails types and out-of-range values", () => {
  const invalidCases: unknown[] = [
    "bad",
    { confirmFailures: 0 },
    { confirmFailures: 21 },
    { cooldownMs: -1 },
    { maxAttempts: 0 },
    { windowMs: 999 },
  ];

  for (const guardrails of invalidCases) {
    assert.throws(() =>
      validateConfig({
        targets: [
          {
            name: "svc",
            probe: { url: "http://127.0.0.1:8080/health" },
            guardrails,
          },
        ],
      }),
    );
  }
});

test("loads valid configuration JSON from disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-cfg-"));
  const file = join(dir, "targets.json");
  await writeFile(
    file,
    JSON.stringify({
      targets: [{ name: "disk-svc", probe: { url: "http://127.0.0.1:8080/health" } }],
    }),
  );

  const cfg = await loadConfig(file);
  assert.equal(cfg.targets[0]?.name, "disk-svc");
});
