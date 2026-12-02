import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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

test("validates flat read-only probe composition and keeps child scheduling at the target", () => {
  const checks = [
    { id: "listener", probe: { kind: "tcp", host: "127.0.0.1", port: 12345 } },
    { id: "http", probe: { url: "http://127.0.0.1:12345/health" } },
  ];
  const probe = { kind: "composite", mode: "all", checks };
  const validated = validateConfig({ targets: [{ name: "service", probe }] });
  const target = validated.targets[0];
  assert.equal(target?.policy?.handler, "observe");
  assert.equal(target?.probe.intervalMs, 30_000);
  assert.equal(target?.probe.kind, "composite");
  assert.equal(target.probe.checks[0]?.probe.intervalMs, undefined);
  assert.deepEqual(validateConfig(JSON.parse(JSON.stringify(validated))), validated);

  for (const invalid of [
    { ...probe, checks: [] },
    { ...probe, checks: checks.slice(0, 1) },
    { ...probe, checks: Array(9).fill(checks[0]) },
    { ...probe, mode: "xor" },
    { ...probe, reference: "another-target" },
    { ...probe, checks: [checks[0], { ...checks[1], id: "listener" }] },
    { ...probe, checks: [checks[0], { ...checks[1], id: "no spaces" }] },
    { ...probe, checks: [checks[0], { id: "nested", probe }] },
    { ...probe, checks: [checks[0], { id: "interval", probe: { ...checks[1]?.probe, intervalMs: 100 } }] },
    { ...probe, checks: [checks[0], { id: "external", target: "another-target" }] },
    { ...probe, checks: [checks[0], { id: "bad-leaf", probe: { kind: "command", argv: ["/usr/bin/true"] } }] },
  ]) {
    assert.throws(() => validateConfig({ targets: [{ name: "service", probe: invalid }] }), /probe/);
  }
  for (const policy of [{ handler: "local-agent" }, { handler: "deterministic" }]) {
    assert.throws(() => validateConfig({ targets: [{ name: "service", probe, policy }] }), /read-only composite/);
  }
  assert.throws(() => validateConfig({
    targets: [{ name: "service", probe, recovery: { kind: "restart", allowed: true } }],
  }), /read-only composite/);
});

test("validates optional HTTP JSON field checks", () => {
  const url = "http://127.0.0.1:8080/health";
  const jsonEquals = [
    { path: ["service", "ready"], equals: true },
    { path: ["queued"], equals: 0 },
    { path: ["error"], equals: null },
  ];
  const readProbe = (probe: unknown) => validateConfig({ targets: [{ name: "svc", probe }] }).targets[0]?.probe;
  assert.deepEqual(readProbe({ url, jsonEquals }), { ...readProbe({ url }), jsonEquals });
  assert.ok(!Object.hasOwn(readProbe({ url })!, "jsonEquals"));
  for (const bad of [
    [], null, [{ path: [], equals: true }], [{ path: [0], equals: true }],
    [{ path: [""], equals: 0 }], [{ path: Array(9).fill("nested"), equals: true }],
    [{ path: ["x".repeat(129)], equals: null }], Array(17).fill(jsonEquals[0]),
    [{ path: ["ready"] }], [{ path: ["ready"], equals: {} }],
    [{ path: ["ready"], equals: Infinity }], [{ path: ["ready"], equals: true, typo: true }],
  ]) {
    assert.throws(() => readProbe({ url, jsonEquals: bad }), /jsonEquals/);
  }
  assert.throws(() => readProbe({ url, method: "HEAD", jsonEquals }), /requires an HTTP GET/);
  assert.throws(() => readProbe({ kind: "tcp", host: "127.0.0.1", port: 8080, jsonEquals }), /requires an HTTP GET/);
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

test("loads shipped config/targets.example.json and rejects missing or malformed JSON files", async (t) => {
  const example = await loadConfig(fileURLToPath(new URL("../config/targets.example.json", import.meta.url)));
  assert.ok(example.targets.length >= 1);

  await assert.rejects(loadConfig("/nonexistent/ioa-config-missing.json"), /cannot read config/);

  const dir = await mkdtemp(join(tmpdir(), "ioa-cfg-badjson-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const badFile = join(dir, "bad.json");
  await writeFile(badFile, "{not-json", "utf8");
  await assert.rejects(loadConfig(badFile), /not valid JSON/);
});

test("reports unknown fields at their full path for each configuration branch", () => {
  const url = "http://127.0.0.1:8080/health";
  const target = { name: "service", probe: { url } };
  const composite = {
    kind: "composite", mode: "all",
    checks: [{ id: "a", probe: { url } }, { id: "b", probe: { url } }],
  };
  const cases: [string, unknown][] = [
    ["config.extra", { targets: [target], extra: true }],
    ["targets[0].poll", { targets: [{ ...target, poll: true }] }],
    ["targets[0].guardrails.confirmFailuers", { targets: [{ ...target, guardrails: { confirmFailuers: 3 } }] }],
    ["targets[0].verification.delayMS", { targets: [{ ...target, verification: { delayMS: 500 } }] }],
    ["targets[0].policy.escalateON", { targets: [{ ...target, policy: { escalateON: [] } }] }],
    ["targets[0].recovery.arg", { targets: [{ ...target, recovery: { kind: "restart", allowed: false, command: "legacy", arg: [] } }] }],
    ["targets[0].probe.mode", { targets: [{ ...target, probe: { url, mode: "all" } }] }],
    ["targets[0].probe.checks[0].reference", { targets: [{ ...target, probe: {
      ...composite, checks: [{ ...composite.checks[0], reference: true }, composite.checks[1]],
    } }] }],
    ["targets[0].probe.checks[1].probe.expectedStats", { targets: [{ ...target, probe: {
      ...composite, checks: [composite.checks[0], { id: "b", probe: { url, expectedStats: 200 } }],
    } }] }],
    ["targets[0].probe.jsonEquals[0].equal", { targets: [{ ...target, probe: { url, jsonEquals: [{ path: ["ok"], equal: true }] } }] }],
    ['targets[0].probe["unexpected.key"]', { targets: [{ ...target, probe: { url, "unexpected.key": true } }] }],
  ];
  for (const [path, config] of cases) {
    assert.throws(() => validateConfig(config), { message: `${path} is an unknown field` });
  }

  for (const [extra, probe] of [
    ["port", { url, port: 8080 }],
    ["expectedStatus", { kind: "tcp", host: "localhost", port: 8080, expectedStatus: 200 }],
    ["hostname", { kind: "launchd", label: "com.example.fixture", hostname: "localhost" }],
    ["requireRunning", { kind: "interface", interface: "en0", requireRunning: true }],
    ["requireIpv4", { kind: "dns", hostname: "localhost", requireIpv4: true }],
    ["expectedStatus", { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], expectedStatus: 200 }],
    ["timeoutMs", { ...composite, timeoutMs: 3000 }],
  ]) {
    assert.throws(() => validateConfig({ targets: [{ name: "service", probe }] }),
      { message: `targets[0].probe.${extra} is an unknown field` });
  }
});

test("validates an optional unscheduled leaf probe for recovery verification", () => {
  const target = { name: "service", probe: { url: "http://127.0.0.1:8080/live" } };
  const probe = { kind: "http", url: "http://127.0.0.1:8080/ready", jsonEquals: [{ path: ["ready"], equals: true }] };
  const verification = { probe, timeoutMs: 100 };
  const accepted = validateConfig({ targets: [{
    ...target, recovery: { kind: "restart", allowed: false }, verification: { probe },
  }] });
  assert.deepEqual(accepted.targets[0]?.verification, {
    attempts: 5,
    delayMs: 1000,
    probe: { ...probe, method: undefined, expectedStatus: undefined, timeoutMs: 3000 },
  });
  assert.throws(() => validateConfig({ targets: [{ ...target, verification }] }),
    { message: "targets[0].verification.timeoutMs is an unknown field" });

  for (const invalid of [{ ...probe, intervalMs: 500 }, { kind: "composite" }]) {
    assert.throws(() => validateConfig({ targets: [{ ...target, verification: { probe: invalid } }] }),
      { message: "targets[0].verification.probe must be a leaf probe without intervalMs" });
  }
  assert.throws(() => validateConfig({ targets: [{
    ...target, verification: { probe: { ...probe, expectedStats: 200 } },
  }] }), { message: "targets[0].verification.probe.expectedStats is an unknown field" });

  const composite = { kind: "composite", mode: "all", checks: [
    { id: "live", probe: target.probe }, { id: "ready", probe },
  ] };
  assert.throws(() => validateConfig({ targets: [{ ...target, probe: composite, verification: { probe } }] }),
    { message: "targets[0].verification.probe is unavailable for a read-only composite target" });
});

test("rejects top-level, target, probe, recovery, dependsOn, and verification validation errors", () => {
  for (const badConfig of [null, "bad", [], { targets: "nope" }]) {
    assert.throws(() => validateConfig(badConfig), /config\.targets must be an array/);
  }

  for (const badTarget of [
    null,
    "str",
    { name: "  ", probe: { url: "http://127.0.0.1:8080" } },
    { name: "svc", probe: null },
  ]) {
    assert.throws(() => validateConfig({ targets: [badTarget] }));
  }

  assert.throws(
    () =>
      validateConfig({
        targets: [
          { name: "dup", probe: { url: "http://127.0.0.1:8080" } },
          { name: "dup", probe: { url: "http://127.0.0.1:8080" } },
        ],
      }),
    /duplicate target name: dup/,
  );

  // Valid probe edge options
  const validEdge = validateConfig({
    targets: [
      {
        name: "http-204",
        probe: { url: "http://127.0.0.1:8080", expectedStatus: 204, timeoutMs: 1000 },
        dependsOn: [],
        recovery: { kind: "restart", allowed: false },
        verification: { attempts: 2, delayMs: 500 },
      },
      {
        name: "launchd-sys",
        probe: { kind: "launchd", label: "com.example.sys", domain: "system" },
      },
      {
        name: "launchd-user",
        probe: { kind: "launchd", label: "com.example.user", domain: "user/501" },
      },
      {
        name: "dns-v6",
        probe: { kind: "dns", hostname: "example.com", family: 6 },
      },
    ],
  });
  assert.equal(validEdge.targets[0]?.dependsOn, undefined);
  assert.equal(validEdge.targets[0]?.recovery?.allowed, false);
  assert.deepEqual(validEdge.targets[0]?.verification, { attempts: 2, delayMs: 500 });

  const invalidProbes: unknown[] = [
    { url: "ftp://127.0.0.1/health" },
    { url: "http://127.0.0.1/health", method: "POST" },
    { url: "http://127.0.0.1/health", expectedStatus: 99 },
    { url: "http://127.0.0.1/health", expectedStatus: 600 },
    { url: "http://127.0.0.1/health", expectedStatus: 200.5 },
    { url: "http://127.0.0.1/health", timeoutMs: 0 },
    { url: "http://127.0.0.1/health", timeoutMs: 60_001 },
    { kind: "launchd", label: "a".repeat(129) },
    { kind: "launchd", label: "com.ok", requireRunning: "yes" },
    { kind: "interface", interface: "a".repeat(33) },
    { kind: "interface", interface: "en1", requireIpv4: "yes" },
    { kind: "dns", hostname: "bad.host." },
    { kind: "dns", hostname: "a".repeat(254) },
    { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], matchStdout: "x".repeat(257) },
    { kind: "command", argv: ["/usr/sbin/scutil", "--dns"], expectedExitCode: -1 },
  ];
  for (const probe of invalidProbes) {
    assert.throws(() => validateConfig({ targets: [{ name: "bad-probe", probe }] }));
  }

  for (const dependsOn of ["parent", ["  "]]) {
    assert.throws(() =>
      validateConfig({ targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080" }, dependsOn }] }),
    );
  }

  for (const recovery of [
    "bad",
    { kind: "shell", allowed: false },
    { kind: "restart", allowed: "yes" },
    { kind: "restart", allowed: false, command: null },
    { kind: "restart", allowed: false, executable: "relative", args: [] },
  ]) {
    assert.throws(() =>
      validateConfig({ targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080" }, recovery }] }),
    );
  }

  for (const verification of ["bad", { attempts: 0 }, { attempts: 21 }, { delayMs: 0 }, { delayMs: 10_001 }]) {
    assert.throws(() =>
      validateConfig({ targets: [{ name: "svc", probe: { url: "http://127.0.0.1:8080" }, verification }] }),
    );
  }
});
