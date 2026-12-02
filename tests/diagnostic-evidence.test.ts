import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { promisify } from "node:util";
import { observeLocally, signObservation, verifyObservation } from "../src/diagnostics/evidence.ts";
import type { ObservationScope } from "../src/diagnostics/evidence.ts";

const scope: ObservationScope = {
  requestId: "request-a1",
  observerId: "observer-a",
  checkId: "tcp-readiness",
  targetId: "service-a",
};
const now = Date.parse("2026-12-03T00:00:00.000Z");
const maxAgeMs = 5000;

test("local diagnostic observations preserve three verdicts and omit probe details", () => {
  const at = new Date(now).toISOString();
  const event = { ok: false, at, error: "literal fixture address or error detail" };
  assert.deepEqual(observeLocally(scope, event), { scope, observedAt: now, verdict: "unhealthy" });
  assert.equal(observeLocally(scope, { ...event, ok: true }).verdict, "healthy");
  assert.equal(observeLocally(scope, { ...event, indeterminate: true }).verdict, "indeterminate");
  assert.throws(() => observeLocally(scope, { ...event, at: "unparseable" }), /Invalid local diagnostic/);
});

test("signed observations bind every scope field and reject tampered evidence", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const observation = { scope, observedAt: now - 1, verdict: "unhealthy" } as const;
  const signed = signObservation(observation, privateKey);
  const options = { scope, publicKey, now, maxAgeMs };

  assert.deepEqual(verifyObservation(signed, options), { status: "accepted", observation });
  for (const field of ["requestId", "observerId", "checkId", "targetId"] as const) {
    assert.deepEqual(verifyObservation(signed, {
      ...options, scope: { ...scope, [field]: "another" },
    }), { status: "unknown", reason: "scope-mismatch" });
  }
  assert.deepEqual(verifyObservation(signed, { ...options, publicKey: other.publicKey }),
    { status: "unknown", reason: "invalid-signature" });
  assert.deepEqual(verifyObservation({
    ...signed, observation: { ...signed.observation, verdict: "healthy" },
  }, options), { status: "unknown", reason: "invalid-signature" });
  assert.deepEqual(verifyObservation({
    ...signed, observation: { ...signed.observation, observedAt: now },
  }, options), { status: "unknown", reason: "invalid-signature" });
  assert.deepEqual(verifyObservation({ ...signed, extra: "unsupported" }, options),
    { status: "unknown", reason: "invalid" });
  assert.deepEqual(verifyObservation({
    ...signed, observation: { ...signed.observation, scope: { ...scope, observerId: "other" } },
  }, { ...options, scope: { ...scope, observerId: "other" } }), { status: "unknown", reason: "invalid-signature" });
});

test("missing and out-of-window peer evidence stay unknown", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const options = { scope, publicKey, now, maxAgeMs };
  const signedAt = (observedAt: number) => signObservation({ scope, observedAt, verdict: "unhealthy" }, privateKey);
  assert.deepEqual(verifyObservation(undefined, options), { status: "unknown", reason: "missing" });
  assert.deepEqual(verifyObservation(signedAt(now - maxAgeMs - 1), options), { status: "unknown", reason: "stale" });
  assert.deepEqual(verifyObservation(signedAt(now + 1), options), { status: "unknown", reason: "future" });
  assert.equal(verifyObservation(signedAt(now - maxAgeMs), options).status, "accepted");
  assert.equal(verifyObservation(signedAt(now), options).status, "accepted");
});

test("separate peer process signs a real loopback TCP observation", async (t) => {
  const server = createServer((socket) => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import { generateKeyPairSync } from "node:crypto";
    import { observeLocally, signObservation } from ${JSON.stringify(new URL("../src/diagnostics/evidence.ts", import.meta.url).href)};
    import { probe } from ${JSON.stringify(new URL("../src/monitor/probe.ts", import.meta.url).href)};
    const scope = JSON.parse(process.argv[1]);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const event = await probe({ name: scope.targetId, probe: { kind: "tcp", host: "127.0.0.1", port: Number(process.argv[2]) } });
    process.stdout.write(JSON.stringify({
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
      envelope: signObservation(observeLocally(scope, event), privateKey),
    }));
  `, JSON.stringify(scope), String(address.port)], { timeout: 5000 });

  // The supervised child provides the test fixture's trusted key. Envelopes carry no key.
  const { publicKeyPem, envelope } = JSON.parse(stdout);
  const accepted = verifyObservation(envelope, { scope, publicKey: createPublicKey(publicKeyPem), maxAgeMs });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.observation.verdict, "healthy");
  assert.equal(accepted.observation.scope.observerId, scope.observerId);
  assert.doesNotMatch(JSON.stringify(envelope), /127\.0\.0\.1|PRIVATE KEY|PUBLIC KEY/);
});
