import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import {
  isAllowedCommandProbe, isHttpStatus, validateHttpReadRequest, validateHttpTestConditions, validateLaunchdService,
  validateProbeTimeout, validateTcpEndpoint,
} from "../config.ts";
import type {
  CommandProbeRunResult,
  CommandProbeSettings,
  CompositeProbeEvidence,
  CompositeProbeSettings,
  DnsProbeSettings,
  HttpBodyEvidence,
  HttpEvidence,
  HttpReadRequest,
  HttpTestConditions,
  InterfaceProbeSettings,
  JsonFieldCheck,
  LaunchdEvidence,
  LaunchdProbeSettings,
  LocalEvidence,
  LocalEvidenceKind,
  ProbeAssessment,
  ProbeEvent,
  ProbeOptions,
  ProbeSettings,
  ProbeVerdict,
  TargetConfig,
  TcpEvidence,
  TcpObservation,
  TcpProbeSettings,
} from "../types.ts";
import {
  parseIfconfigOutput,
  parseLaunchctlPrint,
  runBoundedCommand,
  sanitizeSummary,
} from "./probe-adapters.ts";

type ProbeObservation = Omit<ProbeEvent, "latencyMs" | "at">;

function localEvidence<Kind extends LocalEvidenceKind>(
  kind: Kind, target: string, started: number,
): LocalEvidence<Kind> {
  return {
    id: randomUUID(), kind, target, observer: "local", at: new Date().toISOString(),
    latencyMs: Math.max(0, Date.now() - started),
  };
}

function assess(
  { id, kind, at, latencyMs }: LocalEvidence<LocalEvidenceKind>,
  observation: ProbeObservation,
): ProbeAssessment {
  const verdict = observation.indeterminate ? "indeterminate" : observation.ok ? "healthy" : "unhealthy";
  return { ...observation, kind, at, latencyMs, evidenceId: id, verdict };
}

function probeEvent({ evidenceId: _id, verdict: _verdict, ...event }: ProbeAssessment): ProbeEvent {
  return event;
}

function indeterminate(kind: NonNullable<ProbeEvent["kind"]>, error: string): ProbeObservation {
  return { ok: false, indeterminate: true, kind, error };
}

function networkFailure(error: unknown, codes: readonly string[]): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AggregateError) {
    // Mixed connection errors can include an observation failure for one address.
    return error.errors.length > 0 && error.errors.every((cause) => networkFailure(cause, codes));
  }
  const code = (error as NodeJS.ErrnoException).code ?? error.name;
  return codes.includes(code) || networkFailure(error.cause, codes);
}

const ENDPOINT_FAILURES = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"];
const MAX_HTTP_JSON_BYTES = 64 * 1024;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const directCode = (error as { code?: unknown }).code;
    if (typeof directCode === "string" && directCode !== "") {
      return `${error.name}: ${directCode}`;
    }
    const cause = error.cause;
    if (cause instanceof Error) {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && causeCode !== "") {
        return `${error.name}: ${causeCode}`;
      }
    }
    return sanitizeSummary(`${error.name}: ${error.message}`);
  }
  return sanitizeSummary(String(error));
}

export function describeProbe(probeConfig: ProbeSettings): string {
  switch (probeConfig.kind) {
    case "composite":
      return `composite:${probeConfig.mode}`;
    case undefined:
    case "http":
      return probeConfig.url;
    case "tcp":
      return `tcp://${probeConfig.host}:${probeConfig.port}`;
    case "launchd":
      return `launchd://${probeConfig.domain !== undefined ? `${probeConfig.domain}/` : ""}${probeConfig.label}`;
    case "interface":
      return `interface://${probeConfig.interface}`;
    case "dns":
      return `dns://${probeConfig.hostname}`;
    case "command":
      return `command:${probeConfig.argv[0] ?? ""}`;
  }
}

async function probeComposite(
  settings: CompositeProbeSettings,
  name: string,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  // Bind each observation to its check as it completes. Only the reduced result leaves this round.
  const checks = await Promise.all(settings.checks.map(async ({ id, probe: child }):
    Promise<CompositeProbeEvidence["checks"][number]> => {
    const event = await probe({ name, probe: child }, options).catch(() => undefined);
    const verdict: ProbeVerdict = event?.ok ? "healthy"
      : event === undefined || event.indeterminate ? "indeterminate" : "unhealthy";
    return {
      id,
      kind: child.kind ?? "http",
      verdict,
      at: event?.at ?? new Date().toISOString(),
      ...(event?.status === undefined ? {} : { status: event.status }),
    };
  }));
  const decisive = settings.mode === "all" ? "unhealthy" : "healthy";
  let verdict: ProbeVerdict = settings.mode === "all" ? "healthy" : "unhealthy";
  if (checks.some((check) => check.verdict === decisive)) {
    verdict = decisive;
  } else if (checks.some((check) => check.verdict === "indeterminate")) {
    verdict = "indeterminate";
  }
  return {
    ok: verdict === "healthy",
    kind: "composite",
    ...(verdict === "indeterminate"
      ? { indeterminate: true, error: "composite probe could not determine health" }
      : verdict === "unhealthy" ? { error: "composite probe conditions were not met" } : {}),
    composite: { mode: settings.mode, verdict, at: new Date().toISOString(), checks },
  };
}

async function readHttpBody(body: ReadableStream<Uint8Array> | null): Promise<HttpBodyEvidence> {
  if (body === null) return { state: "missing" };
  const reader = body.getReader();
  const bytes = new Uint8Array(MAX_HTTP_JSON_BYTES);
  let length = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      if (length + value.byteLength > bytes.byteLength) {
        return { state: "too-large" };
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return { state: "complete", bytes: bytes.subarray(0, length) };
}

function testHttpJson(bytes: Uint8Array, checks: JsonFieldCheck[]): { ok: boolean; error?: string } {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, error: "HTTP response was not valid JSON" };
  }

  for (const check of checks) {
    let value = json;
    for (const key of check.path) {
      // JSON keys are literal and must exist on the response object itself.
      if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) {
        return { ok: false, error: "HTTP JSON response did not contain a required field" };
      }
      value = (value as Record<string, unknown>)[key];
    }
    if (value !== check.equals) return { ok: false, error: "HTTP JSON response field did not match" };
  }
  return { ok: true };
}

/** Read only the HTTP facts requested by the caller. The body is bounded and stays in memory. */
export async function readHttpEvidence(
  request: HttpReadRequest,
  options: Pick<ProbeOptions, "fetchImpl" | "signal"> = {},
): Promise<HttpEvidence> {
  const { url, method, timeoutMs, readBodyForStatus } = validateHttpReadRequest(request);
  const started = Date.now();
  // Identify the request without embedding an address, credentials or query in its metadata.
  const endpoint = new URL(url);
  const target = createHash("sha256")
    .update(`${method ?? "GET"} ${endpoint.origin}${endpoint.pathname}${endpoint.search}`).digest("hex");
  const stamp = () => localEvidence("http", target, started);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = options.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, options.signal]);
  let status: number | undefined;

  try {
    requestSignal.throwIfAborted();
    const response = await fetchImpl(url, {
      method: method ?? "GET",
      redirect: "manual", // Check the configured endpoint's response, including redirects.
      signal: requestSignal,
    });
    if (!isHttpStatus(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return { ...stamp(), received: false, unavailable: false, error: "HTTP response status was unavailable" };
    }
    status = response.status;
    let body: HttpBodyEvidence = { state: "not-requested" };
    if (status === readBodyForStatus) {
      body = await readHttpBody(response.body);
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    return { ...stamp(), received: true, status, body };
  } catch (error) {
    const unavailable = !options.signal?.aborted &&
      (timeoutSignal.aborted || networkFailure(error, ENDPOINT_FAILURES));
    if (status === undefined) {
      return { ...stamp(), received: false, unavailable, error: describeError(error) };
    }
    const detail = options.signal?.aborted ? "HTTP JSON response read cancelled"
      : timeoutSignal.aborted ? "HTTP JSON response timed out"
      : "HTTP JSON response could not be read";
    // Once headers arrive, a body failure only affects checks that require the body.
    return { ...stamp(), received: true, status, body: { state: "failed", unavailable, error: detail } };
  }
}

function isLocalEvidence<Kind extends LocalEvidenceKind>(
  value: unknown, expectedKind: Kind,
): value is LocalEvidence<Kind> & Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { id, kind, target, observer, at, latencyMs } = value as Record<string, unknown>;
  return kind === expectedKind && observer === "local" && typeof id === "string" && id.trim() !== "" &&
    typeof target === "string" && target.trim() !== "" && typeof at === "string" && Number.isFinite(Date.parse(at)) &&
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0;
}

function isHttpEvidence(value: unknown): value is HttpEvidence {
  if (!isLocalEvidence(value, "http")) return false;
  const { received, status, unavailable, error, body } = value;
  if (received === false) {
    return status === undefined && typeof unavailable === "boolean" && typeof error === "string" && body === undefined;
  }
  if (received !== true || !isHttpStatus(status) || typeof body !== "object" || body === null) return false;
  const { state, bytes } = body as Record<string, unknown>;
  if (state === "failed") {
    const { unavailable, error } = body as Record<string, unknown>;
    return typeof unavailable === "boolean" && typeof error === "string" && bytes === undefined;
  }
  return state === "not-requested" || state === "missing" || state === "too-large" ||
    (state === "complete" && bytes instanceof Uint8Array && bytes.byteLength <= MAX_HTTP_JSON_BYTES);
}

/** Evaluate a health contract without I/O and discard raw response evidence. */
export function testHttpEvidence(
  evidence: HttpEvidence, conditions: HttpTestConditions | "response-received",
): ProbeAssessment {
  if (!isHttpEvidence(evidence)) throw new Error("invalid HTTP evidence");
  const { expectedStatus, jsonEquals } = conditions === "response-received"
    ? {} : validateHttpTestConditions(conditions);
  if (!evidence.received) {
    return assess(evidence, {
      ok: false, error: evidence.error, ...(evidence.unavailable ? {} : { indeterminate: true }),
    });
  }
  const { status } = evidence;
  if (conditions === "response-received") return assess(evidence, { status, ok: true });
  if (status !== (expectedStatus ?? 200)) return assess(evidence, { status, ok: false });
  if (jsonEquals === undefined) return assess(evidence, { status, ok: true });

  switch (evidence.body.state) {
    case "missing":
      return assess(evidence, { status, ok: false, error: "expected a JSON response body" });
    case "not-requested":
      return assess(evidence, { status, ok: false, indeterminate: true, error: "HTTP JSON response body was not requested" });
    case "too-large":
      return assess(evidence, { status, ok: false, indeterminate: true, error: "HTTP JSON response exceeded 64 KiB" });
    case "failed":
      return assess(evidence, {
        status, ok: false, error: evidence.body.error,
        ...(evidence.body.unavailable ? {} : { indeterminate: true }),
      });
    case "complete":
      return assess(evidence, { status, ...testHttpJson(evidence.body.bytes, jsonEquals) });
  }
}

export async function readTcpEvidence(
  endpoint: Pick<TcpProbeSettings, "host" | "port">,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TcpEvidence> {
  validateProbeTimeout(timeoutMs);
  const { host, port } = validateTcpEndpoint(endpoint.host, endpoint.port);
  const started = Date.now();
  const target = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  if (signal?.aborted) {
    return { ...localEvidence("tcp", target, started), outcome: "unobserved", error: "tcp probe cancelled" };
  }
  return new Promise((resolve) => {
    let socket: ReturnType<typeof createConnection> | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: TcpObservation) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      socket?.destroy();
      resolve({ ...localEvidence("tcp", target, started), ...result });
    };

    const onAbort = () => {
      finish({ outcome: "unobserved", error: "tcp probe cancelled" });
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      finish({ outcome: "timed-out", error: `tcp probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    try {
      socket = createConnection({ host, port });
    } catch (error) {
      finish({ outcome: "unobserved", error: describeError(error) });
      return;
    }

    socket.once("connect", () => {
      finish({ outcome: "connected" });
    });

    socket.once("error", (error) => {
      const outcome = networkFailure(error, ["ECONNREFUSED"]) ? "refused"
        : networkFailure(error, ["ETIMEDOUT"]) ? "timed-out"
        : networkFailure(error, ENDPOINT_FAILURES) ? "connection-failed"
        : "unobserved";
      finish({ outcome, error: describeError(error) });
    });
  });
}

export function testTcpEvidence(evidence: TcpEvidence): ProbeAssessment {
  if (!isLocalEvidence(evidence, "tcp") ||
      (evidence.outcome !== "connected" && (
        typeof evidence.error !== "string" ||
        !["refused", "timed-out", "connection-failed", "unobserved"].includes(evidence.outcome)
      ))) {
    throw new Error("invalid TCP evidence");
  }
  if (evidence.outcome === "connected") return assess(evidence, { ok: true, summary: "connected" });
  return assess(evidence, {
    ok: false, error: evidence.error, ...(evidence.outcome === "unobserved" ? { indeterminate: true } : {}),
  });
}

async function probeDns(
  config: DnsProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  const lookupFn =
    options.dnsLookupImpl ??
    ((hostname: string, opts: { family?: 4 | 6; all: true }) => dnsLookup(hostname, opts));

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const lookupPromise = Promise.resolve().then(() => lookupFn(config.hostname, {
    ...(config.family !== undefined ? { family: config.family } : {}),
    all: true,
  }));

  const guardPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("dns probe cancelled"));
    activeSignal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      reject(new Error(`dns probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const results = await Promise.race([lookupPromise, guardPromise]);
    if (!Array.isArray(results)) return indeterminate("dns", "dns lookup returned invalid results");
    const ok = results.length > 0;
    return {
      ok,
      kind: "dns",
      summary: `resolved ${results.length} record(s)`,
      ...(ok ? {} : { error: "dns lookup returned no records" }),
    };
  } catch (error) {
    const detail = describeError(error);
    return networkFailure(error, ["ENOTFOUND", "ENODATA"])
      ? { ok: false, kind: "dns", error: detail }
      : indeterminate("dns", detail);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined) {
      activeSignal?.removeEventListener("abort", onAbort);
    }
    lookupPromise.catch(() => undefined);
  }
}

export async function readLaunchdEvidence(
  service: Pick<LaunchdProbeSettings, "label" | "domain">,
  timeoutMs: number,
  options: Pick<ProbeOptions, "signal" | "platform" | "commandRunner"> = {},
): Promise<LaunchdEvidence> {
  validateProbeTimeout(timeoutMs);
  const started = Date.now();
  const { label, domain } = validateLaunchdService(service.label, service.domain);
  const scope = domain ?? (typeof process.getuid === "function" ? `gui/${process.getuid()}` : "system");
  const target = `${scope}/${label}`;
  const stamp = () => localEvidence("launchd", target, started);
  const platform = options.platform ?? process.platform;
  if (options.signal?.aborted) {
    return { ...stamp(), outcome: "unobserved", error: "launchd probe cancelled" };
  }
  if (platform !== "darwin" && options.commandRunner === undefined) {
    return { ...stamp(), outcome: "unobserved", error: `launchd probe is only supported on darwin (current: ${platform})` };
  }

  const runner = options.commandRunner ?? runBoundedCommand;
  const run = await runner(["launchctl", "print", target], { timeoutMs, signal: options.signal });

  const error = commandObservationError(run, "launchd", timeoutMs);
  if (error !== undefined) return { ...stamp(), outcome: "unobserved", error };
  if (run.exitCode !== 0) {
    if (run.exitCode === 113 && /could not find service/i.test(run.stderr)) {
      return { ...stamp(), outcome: "missing", exitCode: run.exitCode };
    }
    return { ...stamp(), outcome: "unobserved", error: `launchctl print failed (exit ${run.exitCode})` };
  }
  return { ...stamp(), outcome: "loaded", ...parseLaunchctlPrint(run.stdout) };
}

export function testLaunchdEvidence(evidence: LaunchdEvidence, requireRunning = true): ProbeAssessment {
  if (!isLocalEvidence(evidence, "launchd")) throw new Error("invalid launchd evidence");
  if (typeof requireRunning !== "boolean") throw new Error("requireRunning must be a boolean");
  if (evidence.outcome === "unobserved") {
    if (typeof evidence.error !== "string") throw new Error("invalid launchd evidence");
    return assess(evidence, { ok: false, indeterminate: true, error: evidence.error });
  }
  if (evidence.outcome === "missing") {
    if (evidence.exitCode !== 113) throw new Error("invalid launchd evidence");
    return assess(evidence, { ok: false, status: evidence.exitCode, error: "launchd service not found" });
  }

  if (evidence.outcome !== "loaded") throw new Error("invalid launchd evidence");
  const { state, pid } = evidence;
  if ((state !== undefined && (typeof state !== "string" || state.trim() === "")) ||
      (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 0))) {
    throw new Error("invalid launchd evidence");
  }
  if (requireRunning && state === undefined && pid === undefined) {
    return assess(evidence, {
      ok: false, status: 0, indeterminate: true,
      summary: "launchd state unavailable", error: "launchctl output did not contain service state",
    });
  }

  // Some launchctl output only supplies a PID. An explicit state takes precedence.
  const running = state === undefined ? pid !== undefined && pid > 0 : state.toLowerCase() === "running";
  const summary = sanitizeSummary(`state=${state ?? "unknown"}${pid === undefined ? "" : ` pid=${pid}`}`);
  const ok = !requireRunning || running;
  return assess(evidence, {
    ok, status: 0, summary, ...(ok ? {} : { error: `launchd service state is ${state ?? "not running"}` }),
  });
}

async function probeInterface(
  config: InterfaceProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  const platform = options.platform ?? process.platform;
  const requireIpv4 = config.requireIpv4 ?? false;

  if (platform === "darwin" || options.commandRunner !== undefined) {
    const runner = options.commandRunner ?? runBoundedCommand;
    const run = await runner(["ifconfig", config.interface], { timeoutMs, signal: activeSignal });
    const error = commandObservationError(run, "interface", timeoutMs);
    if (error !== undefined) return indeterminate("interface", error);
    if (run.exitCode !== 0) {
      if (!/does not exist|no such device/i.test(run.stderr)) {
        return indeterminate("interface", `ifconfig failed (exit ${run.exitCode})`);
      }
      return { ok: false, kind: "interface", status: run.exitCode ?? undefined, error: "interface not found" };
    }
    return { ...parseIfconfigOutput(run.stdout, requireIpv4), kind: "interface", status: 0 };
  }

  const ifaceMap = (options.networkInterfacesImpl ?? networkInterfaces)();
  const entries = ifaceMap[config.interface];
  if (entries === undefined || entries.length === 0) {
    return {
      ok: false,
      kind: "interface",
      error: `interface ${config.interface} not found or has no addresses`,
    };
  }
  const hasIpv4 = entries.some((entry) => entry.family === "IPv4" || entry.family === 4);
  const summary = `up,ipv4=${hasIpv4 ? "present" : "absent"}`;
  if (requireIpv4 && !hasIpv4) {
    return {
      ok: false,
      kind: "interface",
      summary,
      error: "interface has no IPv4 address",
    };
  }
  return { ok: true, kind: "interface", summary };
}

function commandObservationError(
  run: CommandProbeRunResult,
  kind: "launchd" | "interface" | "command",
  timeoutMs: number,
): string | undefined {
  if (run.aborted) return `${kind} probe cancelled`;
  if (run.timedOut) return `${kind} probe timed out after ${timeoutMs}ms`;
  if (run.outputOverflow) return `${kind} probe command exceeded 64 KiB output limit`;
  if (run.spawnError !== undefined) return `${kind} probe command could not start`;
  if (run.signal !== null || run.exitCode === null) {
    return `${kind} probe command did not exit normally`;
  }
  return undefined;
}

async function probeCommand(
  config: CommandProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  if (!isAllowedCommandProbe(config.argv)) {
    return indeterminate("command", "command probe argv is outside the read-only allowlist");
  }

  const runner = options.commandRunner ?? runBoundedCommand;
  const run = await runner(config.argv, { timeoutMs, signal: activeSignal });
  const issue = commandObservationError(run, "command", timeoutMs);
  if (issue !== undefined) return indeterminate("command", issue);

  const expectedExitCode = config.expectedExitCode ?? 0;
  const exitMatch = run.exitCode === expectedExitCode && run.signal === null;
  // An exit status or match is reported without persisting the command's output.
  const stdoutMatch =
    config.matchStdout === undefined || run.stdout.includes(config.matchStdout);
  const ok = exitMatch && stdoutMatch;

  if (!ok) {
    const error = !exitMatch
      ? `command exited with code ${run.exitCode ?? "null"}${run.signal !== null ? ` (${run.signal})` : ""}`
      : `command stdout did not match expected substring`;
    return {
      ok: false,
      kind: "command",
      ...(run.exitCode !== null ? { status: run.exitCode } : {}),
      error,
    };
  }

  return {
    ok: true,
    kind: "command",
    status: run.exitCode ?? 0,
  };
}

/**
 * Read-only health probe across the capability catalog (`http`, `tcp`, `launchd`,
 * `interface`, `dns`, `command`). All probe kinds share the same bounded timeout
 * and final-observation AbortSignal contract.
 */
export async function probe(target: TargetConfig, options: ProbeOptions = {}): Promise<ProbeEvent> {
  const started = Date.now();
  const configuredTimeoutMs = target.probe.kind === "composite" ? 3000 : target.probe.timeoutMs ?? 3000;
  // Verification may request one final observation with an already-aborted signal.
  const timeoutMs =
    options.signal?.aborted === true ? Math.min(configuredTimeoutMs, 1000) : configuredTimeoutMs;
  const activeSignal =
    options.signal !== undefined && !options.signal.aborted ? options.signal : undefined;

  let outcome: ProbeObservation;
  switch (target.probe.kind) {
    case "composite":
      outcome = await probeComposite(target.probe, target.name, options);
      break;
    case undefined:
    case "http": {
      const { url, method, expectedStatus, jsonEquals } = target.probe;
      const evidence = await readHttpEvidence({
        url, method, timeoutMs,
        ...(jsonEquals === undefined ? {} : { readBodyForStatus: expectedStatus ?? 200 }),
      }, { fetchImpl: options.fetchImpl, signal: activeSignal });
      return probeEvent(testHttpEvidence(evidence, { expectedStatus, jsonEquals }));
    }
    case "tcp": {
      let evidence: TcpEvidence;
      try {
        evidence = await readTcpEvidence(target.probe, timeoutMs, activeSignal);
      } catch (error) {
        // Keep the existing indeterminate result for a bad endpoint supplied directly to probe().
        outcome = indeterminate("tcp", describeError(error));
        break;
      }
      return probeEvent(testTcpEvidence(evidence));
    }
    case "dns":
      outcome = await probeDns(target.probe, timeoutMs, activeSignal, options);
      break;
    case "launchd": {
      const evidence = await readLaunchdEvidence(target.probe, timeoutMs, { ...options, signal: activeSignal });
      return probeEvent(testLaunchdEvidence(evidence, target.probe.requireRunning));
    }
    case "interface":
      outcome = await probeInterface(target.probe, timeoutMs, activeSignal, options);
      break;
    case "command":
      outcome = await probeCommand(target.probe, timeoutMs, activeSignal, options);
      break;
  }

  return {
    ...outcome,
    latencyMs: Date.now() - started,
    at: outcome.composite?.at ?? new Date().toISOString(),
  };
}
