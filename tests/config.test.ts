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

test("validates policy defaults, escalateOn deduplication, and invalid policy values", () => {
  const cfg = validateConfig({
    targets: [
      {
        name: "policy-svc",
        probe: { url: "http://127.0.0.1:8080/health" },
        policy: {
          severity: "critical",
          priority: "P0",
          handler: "observe",
          escalateOn: ["unknown", "unknown", "escalated"],
        },
      },
    ],
  });

  assert.deepEqual(cfg.targets[0]?.policy, {
    severity: "critical",
    priority: "P0",
    handler: "observe",
    escalateOn: ["unknown", "escalated"],
  });

  const invalidPolicies: unknown[] = [
    "bad",
    { severity: null },
    { priority: null },
    { handler: null },
    { severity: "urgent" },
    { priority: "P9" },
    { handler: "auto-magic" },
    { escalateOn: "escalated" },
    { escalateOn: ["recovered"] },
  ];

  const defaultPolicyCfg = validateConfig({
    targets: [
      {
        name: "default-policy-svc",
        probe: { url: "http://127.0.0.1:8080/health" },
        policy: {},
      },
    ],
  });
  assert.deepEqual(defaultPolicyCfg.targets[0]?.policy, {
    severity: "medium",
    priority: "P2",
    handler: "deterministic",
  });

  const localAgentCfg = validateConfig({
    targets: [
      {
        name: "local-agent-svc",
        probe: { url: "http://127.0.0.1:8080/health" },
        policy: { handler: "local-agent" },
      },
    ],
  });
  assert.equal(localAgentCfg.targets[0]?.policy?.handler, "local-agent");

  for (const policy of invalidPolicies) {
    assert.throws(() =>
      validateConfig({
        targets: [
          {
            name: "svc",
            probe: { url: "http://127.0.0.1:8080/health" },
            policy,
          },
        ],
      }),
    );
  }
});

test("validates probe.intervalMs defaults and bounds", () => {
  const defaulted = validateConfig({
    targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080/health" } }],
  });
  assert.equal(defaulted.targets[0]?.probe.intervalMs, 30_000);

  const custom = validateConfig({
    targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080/health", intervalMs: 500 } }],
  });
  assert.equal(custom.targets[0]?.probe.intervalMs, 500);

  for (const intervalMs of [null, 99, 3_600_001, 1.5]) {
    assert.throws(() =>
      validateConfig({
        targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080/health", intervalMs } }],
      }),
    );
  }
});
