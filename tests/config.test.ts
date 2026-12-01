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

test("rejects enabled legacy recovery with a migration hint and reads disabled legacy recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-legacy-recovery-"));
  const file = join(dir, "targets.json");
  const target = {
    name: "legacy-recovery",
    probe: { url: "http://127.0.0.1:8080/health" },
  };
  const command = "echo disabled";
  await writeFile(file, JSON.stringify({
    targets: [{ ...target, recovery: { kind: "restart", allowed: true, command } }],
  }));
  await assert.rejects(loadConfig(file), /targets\[0\]\.recovery\.command.*executable.*args/);

  await writeFile(file, JSON.stringify({
    targets: [{ ...target, recovery: { kind: "restart", allowed: false, command } }],
  }));
  assert.deepEqual((await loadConfig(file)).targets[0]?.recovery, {
    kind: "restart", allowed: false, timeoutMs: 15_000,
  });
});

test("validates an absolute recovery executable and literal string arguments", () => {
  const loadRecovery = (recovery: object) => validateConfig({
    targets: [{
      name: "structured-recovery",
      probe: { url: "http://127.0.0.1:8080/health" },
      recovery: { kind: "restart", allowed: true, ...recovery },
    }],
  }).targets[0]?.recovery;

  const executable = "/path with spaces/restart";
  const args = ["", "two words", "$HOME", "a;b"];
  assert.deepEqual(loadRecovery({ executable, args }), {
    kind: "restart", allowed: true, executable, args, timeoutMs: 15_000,
  });
  assert.throws(() => loadRecovery({ executable: "restart", args }), /recovery\.executable/);
  assert.throws(() => loadRecovery({ executable: "/restart\x00", args }), /recovery\.executable/);
  assert.throws(() => loadRecovery({ executable }), /recovery\.args/);
  assert.throws(() => loadRecovery({ executable, args: ["ok", 1] }), /recovery\.args/);
  assert.throws(() => loadRecovery({ executable, args: ["bad\x00arg"] }), /recovery\.args/);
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

test("validates capability probe catalog kinds and rejects invalid definitions or unlisted commands", () => {
  const cfg = validateConfig({
    targets: [
      {
        name: "http-explicit",
        probe: { kind: "http", url: "https://127.0.0.1:8443/health", method: "HEAD" },
      },
      {
        name: "tcp-proxy",
        probe: { kind: "tcp", host: "127.0.0.1", port: 7890 },
      },
      {
        name: "launchd-ollama",
        probe: { kind: "launchd", label: "com.example.ollama", domain: "gui/501", requireRunning: false },
      },
      {
        name: "iface-wifi",
        probe: { kind: "interface", interface: "en1", requireIpv4: true },
      },
      {
        name: "dns-core",
        probe: { kind: "dns", hostname: "localhost", family: 4 },
      },
      {
        name: "cmd-dns-settings",
        probe: {
          kind: "command",
          argv: ["/usr/sbin/scutil", "--dns"],
          expectedExitCode: 0,
          matchStdout: "ok",
        },
      },
    ],
  });

  assert.equal(cfg.targets.length, 6);
  assert.equal(cfg.targets[0]?.probe.kind, "http");
  assert.equal(cfg.targets[1]?.probe.kind, "tcp");
  assert.equal(cfg.targets[2]?.probe.kind, "launchd");
  assert.equal(cfg.targets[3]?.probe.kind, "interface");
  assert.equal(cfg.targets[4]?.probe.kind, "dns");
  assert.equal(cfg.targets[5]?.probe.kind, "command");

  const invalidProbes: unknown[] = [
    { kind: "unknown-kind" },
    { kind: "tcp", host: "  ", port: 80 },
    { kind: "tcp", host: "bad host", port: 80 },
    { kind: "tcp", host: "127.0.0.1", port: 0 },
    { kind: "tcp", host: "127.0.0.1", port: 70000 },
    { kind: "launchd", label: "bad label!" },
    { kind: "launchd", label: "-bad" },
    { kind: "launchd", label: ".." },
    { kind: "launchd", label: "com.ok", domain: "invalid" },
    { kind: "interface", interface: "en 0" },
    { kind: "interface", interface: "-a" },
    { kind: "dns", hostname: ".bad.host" },
    { kind: "dns", hostname: "-bad" },
    { kind: "dns", hostname: "bad..host" },
    { kind: "dns", hostname: "localhost", family: 5 },
    { kind: "command", argv: [] },
    { kind: "command", argv: ["   "] },
    { kind: "command", argv: ["/bin/sh", "-c", "true"] },
    { kind: "command", argv: [process.execPath, "--version"] },
    { kind: "command", argv: ["scutil", "--dns"] },
    { kind: "command", argv: ["/usr/sbin/scutil", "--proxy"] },
    { kind: "command", argv: ["/usr/sbin/scutil", "--dns", "extra"] },
    { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], expectedExitCode: 256 },
    { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], matchStdout: "" },
  ];

  for (const probe of invalidProbes) {
    assert.throws(() =>
      validateConfig({
        targets: [{ name: "bad-probe", probe }],
      }),
    );
  }
});

test("validates dependsOn deduplication, missing parents, self-deps, and cycles", () => {
  const valid = validateConfig({
    targets: [
      { name: "nic", probe: { kind: "interface", interface: "lo0" } },
      { name: "dns", probe: { kind: "dns", hostname: "localhost" }, dependsOn: ["nic", "nic"] },
      { name: "api", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["dns"] },
    ],
  });
  assert.deepEqual(valid.targets[1]?.dependsOn, ["nic"]);

  // Unknown parent
  assert.throws(() =>
    validateConfig({
      targets: [{ name: "api", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["missing"] }],
    }),
    /unknown target/,
  );

  // Self dependency
  assert.throws(() =>
    validateConfig({
      targets: [{ name: "self", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["self"] }],
    }),
    /cannot depend on itself/,
  );

  // 2-node cycle
  assert.throws(() =>
    validateConfig({
      targets: [
        { name: "a", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["b"] },
        { name: "b", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["a"] },
      ],
    }),
    /cycle/,
  );

  // 3-node cycle
  assert.throws(() =>
    validateConfig({
      targets: [
        { name: "a", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["b"] },
        { name: "b", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["c"] },
        { name: "c", probe: { url: "http://127.0.0.1:8080/health" }, dependsOn: ["a"] },
      ],
    }),
    /cycle/,
  );
});
