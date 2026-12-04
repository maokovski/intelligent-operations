import assert from "node:assert/strict";
import test from "node:test";
import { httpRead, httpTests } from "../src/tools/http.ts";
import { buildRegistry } from "../src/tools/registry.ts";
import { supervisedRestart } from "../src/tools/supervised-write.ts";
import { tcpRead, tcpTests } from "../src/tools/tcp.ts";

test("static registration indexes the declared Read, Test and Write definitions", () => {
  const { readsByProbe, testsById, writesById } = buildRegistry(
    [httpRead, tcpRead], [httpTests, tcpTests], [supervisedRestart],
  );
  assert.equal(readsByProbe.get("http"), httpRead);
  assert.equal(testsById.get("http-response"), httpTests["http-response"]);
  assert.equal(testsById.get("tcp-connect"), tcpTests["tcp-connect"]);
  assert.equal(writesById.get("restart"), supervisedRestart);
});

test("static registration rejects duplicate IDs and multiple Reads for one probe kind", () => {
  assert.throws(() => buildRegistry([httpRead, { ...tcpRead, id: httpRead.id }], [], []), /duplicate Read ID: http-read/);
  assert.throws(() => buildRegistry([httpRead, { ...httpRead, id: "other-http" }], [], []), /duplicate Read probe kind: http/);
  assert.throws(() => buildRegistry(
    [httpRead, tcpRead], [tcpTests, { "tcp-connect": httpTests["http-response"] }], [],
  ), /duplicate Test ID: tcp-connect/);
  assert.throws(() => buildRegistry([], [], [supervisedRestart, { ...supervisedRestart }]), /duplicate Write ID: restart/);
});

test("a Test must reference the actual registered Read definition", () => {
  assert.throws(() => buildRegistry([tcpRead], [httpTests], []), /requires an unregistered Read: http-read/);
  assert.throws(() => buildRegistry([{ ...httpRead }], [httpTests], []), /requires an unregistered Read: http-read/);
});
