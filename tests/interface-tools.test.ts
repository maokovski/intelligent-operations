import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateConfig } from "../src/config.ts";
import { diagnoseBusiness } from "../src/diagnostics/business.ts";
import { readInterfaceEvidence, testInterfaceEvidence } from "../src/monitor/probe.ts";
import type { BusinessConfig, TargetConfig } from "../src/types.ts";

const interfaceTarget = {
  name: "nic", probe: { kind: "interface", interface: "lo0", requireIpv4: true },
} satisfies TargetConfig;
const interfaceCheck = { id: "a-interface", target: interfaceTarget.name, test: "interface-ready" } as const;
const interfaceBusiness = { name: "interface-only", mode: "all", checks: [interfaceCheck] } satisfies BusinessConfig;
const httpTarget = { name: "app", probe: { url: "http://127.0.0.1:18080/health" } } satisfies TargetConfig;
const httpCheck = { id: "b-http", target: httpTarget.name, test: "http-health" } as const;

test("Interface Test reuses macOS facts without re-observing or exposing addresses", async () => {
  let calls = 0;
  const evidence = await readInterfaceEvidence("lo0", 200, {
    platform: "darwin",
    commandRunner: async (argv, options) => {
      calls++;
      assert.deepEqual(argv, ["ifconfig", "lo0"]);
      assert.equal(options.timeoutMs, 200);
      return {
        exitCode: 0, signal: null, aborted: false, timedOut: false, stderr: "",
        stdout: "lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST>\n\tinet6 2001:db8::1\n\tether 00:11:22:33:44:55\n",
      };
    },
  });
  assert.equal(evidence.outcome, "observed");
  assert.equal(evidence.source, "ifconfig");
  if (evidence.outcome !== "observed" || evidence.source !== "ifconfig") assert.fail("expected ifconfig evidence");
  assert.deepEqual(
    { up: evidence.up, running: evidence.running, linkStatus: evidence.linkStatus, hasIpv4: evidence.hasIpv4 },
    { up: true, running: true, linkStatus: undefined, hasIpv4: false },
  );
  const permissive = testInterfaceEvidence(evidence);
  const requiresIpv4 = testInterfaceEvidence(evidence, true);
  assert.equal(permissive.verdict, "healthy");
  assert.equal(requiresIpv4.verdict, "unhealthy");
  assert.equal(permissive.evidenceId, requiresIpv4.evidenceId);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(evidence), /2001:db8|00:11:22:33:44:55/);
});

test("Interface Read distinguishes address-list presence and unknown command results", async () => {
  const observed = await readInterfaceEvidence("lo0", 200, {
    platform: "linux", networkInterfacesImpl: () => ({ lo0: [{ family: "IPv4", address: "192.0.2.1", internal: true }] }),
  });
  assert.equal(observed.source, "address-list");
  assert.equal(observed.outcome, "observed");
  assert.equal(testInterfaceEvidence(observed, true).verdict, "healthy");
  for (const field of ["up", "running", "linkStatus"]) assert.equal(Object.hasOwn(observed, field), false);

  const missing = await readInterfaceEvidence("lo0", 200, {
    platform: "linux", networkInterfacesImpl: () => ({}),
  });
  assert.equal(missing.outcome, "absent");
  assert.equal(testInterfaceEvidence(missing, true).verdict, "unhealthy");

  const inconclusive = await readInterfaceEvidence("lo0", 200, {
    platform: "darwin",
    commandRunner: async () => ({
      exitCode: 0, signal: null, aborted: false, timedOut: false, stderr: "", stdout: "unrecognized output",
    }),
  });
  assert.equal(inconclusive.outcome, "unobserved");
  assert.equal(testInterfaceEvidence(inconclusive, true).verdict, "indeterminate");
});

test("mixed Interface and HTTP evidence produces three-state business verdicts and observable short-circuiting", async (t) => {
  let requests = 0;
  let status = 200;
  const server = createServer((_req, res) => { requests++; res.writeHead(status).end(); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const app = { ...httpTarget, probe: { url: "http://127.0.0.1:" + address.port + "/health" } };

  const examples = [
    { mode: "all", nic: "unhealthy", status: 200, http: "not-evaluated", verdict: "unhealthy" },
    { mode: "any", nic: "unhealthy", status: 200, http: "healthy", verdict: "healthy" },
    { mode: "all", nic: "indeterminate", status: 200, http: "healthy", verdict: "indeterminate" },
    { mode: "any", nic: "indeterminate", status: 200, http: "healthy", verdict: "healthy" },
    { mode: "all", nic: "indeterminate", status: 503, http: "unhealthy", verdict: "unhealthy" },
    { mode: "any", nic: "indeterminate", status: 503, http: "unhealthy", verdict: "indeterminate" },
  ] as const;

  for (const example of examples) {
    requests = 0;
    status = example.status;
    let interfaceReads = 0;
    const config = validateConfig({
      targets: [interfaceTarget, app],
      businesses: [{ name: "mixed", mode: example.mode, checks: [interfaceCheck, httpCheck] }],
    });
    const business = config.businesses?.[0];
    assert.ok(business);
    const report = await diagnoseBusiness(business, config.targets, {
      observation: {
        platform: "darwin",
        commandRunner: async () => {
          interfaceReads++;
          return {
            exitCode: 0, signal: null, aborted: false, timedOut: false, stderr: "",
            stdout: example.nic === "unhealthy" ? "lo0: flags=8048<LOOPBACK,RUNNING,MULTICAST>" : "unrecognized output",
          };
        },
      },
    });
    const context = `${example.mode}: Interface ${example.nic}, HTTP ${example.status}`;
    const evaluatesHttp = example.http !== "not-evaluated";
    assert.equal(report.verdict, example.verdict, context);
    assert.deepEqual(report.checks.map(({ verdict }) => verdict), [example.nic, example.http], context);
    assert.deepEqual(report.steps.map(({ id }) => id), evaluatesHttp
      ? ["read:nic", "a-interface", "read:app", "b-http"] : ["read:nic", "a-interface"], context);
    assert.equal(interfaceReads, 1, context);
    assert.equal(requests, evaluatesHttp ? 1 : 0, context);
  }
});

test("Interface config rejects cross-domain Tests and use in Supervisor Write observation scope", () => {
  assert.throws(() => validateConfig({
    targets: [httpTarget],
    businesses: [{ ...interfaceBusiness, checks: [{ ...interfaceCheck, target: httpTarget.name }] }],
  }), /test does not match the target probe kind/);
  assert.throws(() => validateConfig({
    targets: [interfaceTarget],
    businesses: [{ ...interfaceBusiness, checks: [{ ...interfaceCheck, test: "http-health" }] }],
  }), /test does not match the target probe kind/);

  const verifyTarget = { ...httpTarget, verification: { probe: interfaceTarget.probe } };
  const dependentTarget = { ...httpTarget, dependsOn: [interfaceTarget.name] };
  for (const target of [interfaceTarget, verifyTarget, dependentTarget]) {
    const check = target === interfaceTarget ? interfaceCheck : httpCheck;
    assert.throws(() => validateConfig({
      targets: target === interfaceTarget ? [target] : [target, interfaceTarget],
      businesses: [{
        name: "unsupported-write", mode: "all", checks: [check],
        write: { target: target.name, when: check.id },
      }],
    }), /businesses\[0\]\.write requires local HTTP, TCP or launchd probes/);
  }
});

test("real macOS loopback Interface composes with an isolated HTTP target through the CLI", {
  skip: process.platform !== "darwin",
}, async (t) => {
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.writeHead(200).end(); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const app = { ...httpTarget, probe: { url: "http://127.0.0.1:" + address.port + "/health" } };
  const directory = await mkdtemp(join(tmpdir(), "ioa-interface-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateDir = join(directory, "state");
  const config = join(directory, "targets.json");
  await writeFile(config, JSON.stringify({
    targets: [interfaceTarget, app], businesses: [
      interfaceBusiness,
      { name: "both", mode: "all", checks: [interfaceCheck, httpCheck] },
      { name: "either", mode: "any", checks: [interfaceCheck, httpCheck] },
    ],
  }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--config", config, ...args], {
      env: { ...process.env, IOA_STATE_DIR: stateDir },
    });
    return JSON.parse(stdout);
  };
  const probe = await run("probe", "--target", interfaceTarget.name);
  assert.equal(probe.ok, true);
  assert.equal(probe.kind, "interface");
  const standalone = await run("diagnose", "--business", "interface-only");
  assert.equal(standalone.verdict, "healthy");
  assert.deepEqual(standalone.steps.map(({ id }: { id: string }) => id), ["read:nic", "a-interface"]);
  assert.equal(standalone.steps[0].evidenceId, standalone.steps[1].evidenceId);
  assert.equal(requests, 0);
  const combined = await run("diagnose", "--business", "both");
  assert.equal(combined.verdict, "healthy");
  assert.deepEqual(combined.steps.map(({ id }: { id: string }) => id),
    ["read:nic", "a-interface", "read:app", "b-http"]);
  assert.equal(requests, 1);
  const either = await run("diagnose", "--business", "either");
  assert.equal(either.verdict, "healthy");
  assert.equal(either.checks[1].verdict, "not-evaluated");
  assert.equal(requests, 1);
  await assert.rejects(access(stateDir), { code: "ENOENT" });
});
