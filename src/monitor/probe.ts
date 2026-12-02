import { lookup as dnsLookup } from "node:dns/promises";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { isAllowedCommandProbe } from "../config.ts";
import type {
  CommandProbeRunResult,
  CommandProbeSettings,
  CompositeProbeEvidence,
  CompositeProbeSettings,
  DnsProbeSettings,
  HttpProbeSettings,
  InterfaceProbeSettings,
  JsonFieldCheck,
  LaunchdProbeSettings,
  ProbeEvent,
  ProbeOptions,
  ProbeSettings,
  ProbeVerdict,
  TargetConfig,
  TcpProbeSettings,
} from "../types.ts";
import {
  parseIfconfigOutput,
  parseLaunchctlPrint,
  runBoundedCommand,
  sanitizeSummary,
} from "./probe-adapters.ts";

type ProbeObservation = Omit<ProbeEvent, "latencyMs" | "at">;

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

export function probeTimeoutMs(settings: ProbeSettings): number {
  return settings.kind === "composite"
    ? Math.max(...settings.checks.map(({ probe }) => probe.timeoutMs ?? 3000))
    : settings.timeoutMs ?? 3000;
}

async function probeComposite(
  settings: CompositeProbeSettings,
  name: string,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  const results = await Promise.allSettled(settings.checks.map(({ probe: child }) =>
    probe({ name, probe: child }, options)
  ));
  // Persist results by configured ID without carrying endpoint or raw adapter output.
  const checks: CompositeProbeEvidence["checks"] = settings.checks.map(({ id, probe: child }, index) => {
    const result = results[index];
    const event = result?.status === "fulfilled" ? result.value : undefined;
    const verdict: ProbeVerdict = event?.ok ? "healthy"
      : event === undefined || event.indeterminate ? "indeterminate" : "unhealthy";
    return {
      id,
      kind: child.kind ?? "http",
      verdict,
      at: event?.at ?? new Date().toISOString(),
      ...(event?.status === undefined ? {} : { status: event.status }),
    };
  });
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

async function checkHttpJson(
  body: ReadableStream<Uint8Array> | null,
  checks: JsonFieldCheck[],
): Promise<{ ok: boolean; error?: string; indeterminate?: true }> {
  if (body === null) return { ok: false, error: "expected a JSON response body" };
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
        return { ok: false, indeterminate: true, error: "HTTP JSON response exceeded 64 KiB" };
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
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

async function probeHttp(
  config: HttpProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedStatus = config.expectedStatus ?? 200;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal =
    activeSignal !== undefined ? AbortSignal.any([timeoutSignal, activeSignal]) : timeoutSignal;
  let status: number | undefined;

  try {
    const response = await fetchImpl(config.url, {
      method: config.method ?? "GET",
      redirect: "manual", // Check the configured endpoint's response, including redirects.
      signal: requestSignal,
    });
    status = response.status;
    if (status === expectedStatus && config.jsonEquals !== undefined) {
      return { kind: "http", status, ...await checkHttpJson(response.body, config.jsonEquals) };
    }
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: response.status === expectedStatus,
      kind: "http",
      status: response.status,
    };
  } catch (error) {
    const detail = status === undefined ? describeError(error)
      : activeSignal?.aborted ? "HTTP JSON response read cancelled"
      : timeoutSignal.aborted ? "HTTP JSON response timed out"
      : "HTTP JSON response could not be read";
    const unavailable = !activeSignal?.aborted &&
      (timeoutSignal.aborted || networkFailure(error, ENDPOINT_FAILURES));
    const observation = unavailable ? { ok: false, kind: "http" as const, error: detail }
      : indeterminate("http", detail);
    return status === undefined ? observation : { ...observation, status };
  }
}

async function probeTcp(
  config: TcpProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
): Promise<ProbeObservation> {
  return new Promise((resolve) => {
    let socket: ReturnType<typeof createConnection> | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: ProbeObservation) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      activeSignal?.removeEventListener("abort", onAbort);
      socket?.destroy();
      resolve(result);
    };

    const onAbort = () => {
      finish(indeterminate("tcp", "tcp probe cancelled"));
    };

    activeSignal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      finish({ ok: false, kind: "tcp", error: `tcp probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    try {
      socket = createConnection({ host: config.host, port: config.port });
    } catch (error) {
      finish(indeterminate("tcp", describeError(error)));
      return;
    }

    socket.once("connect", () => {
      finish({ ok: true, kind: "tcp", summary: "connected" });
    });

    socket.once("error", (error) => {
      const detail = describeError(error);
      finish(networkFailure(error, ENDPOINT_FAILURES)
        ? { ok: false, kind: "tcp", error: detail }
        : indeterminate("tcp", detail));
    });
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

async function probeLaunchd(
  config: LaunchdProbeSettings,
  timeoutMs: number,
  activeSignal: AbortSignal | undefined,
  options: ProbeOptions,
): Promise<ProbeObservation> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && options.commandRunner === undefined) {
    return indeterminate("launchd", `launchd probe is only supported on darwin (current: ${platform})`);
  }

  const domain =
    config.domain ??
    (typeof process.getuid === "function" ? `gui/${process.getuid()}` : "system");
  const targetRef = `${domain}/${config.label}`;
  const runner = options.commandRunner ?? runBoundedCommand;
  const run = await runner(["launchctl", "print", targetRef], { timeoutMs, signal: activeSignal });

  const failure = commandObservationFailure(run, "launchd", timeoutMs);
  if (failure !== undefined) return failure;
  if (run.exitCode !== 0) {
    const missing = run.exitCode === 113 && /could not find service/i.test(run.stderr);
    if (!missing) return indeterminate("launchd", `launchctl print failed (exit ${run.exitCode})`);
    return { ok: false, kind: "launchd", status: run.exitCode ?? undefined, error: "launchd service not found" };
  }
  return { ...parseLaunchctlPrint(run.stdout, config.requireRunning ?? true), kind: "launchd", status: 0 };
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
    const failure = commandObservationFailure(run, "interface", timeoutMs);
    if (failure !== undefined) return failure;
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

function commandObservationFailure(
  run: CommandProbeRunResult,
  kind: "launchd" | "interface" | "command",
  timeoutMs: number,
): ProbeObservation | undefined {
  if (run.aborted) return indeterminate(kind, `${kind} probe cancelled`);
  if (run.timedOut) return indeterminate(kind, `${kind} probe timed out after ${timeoutMs}ms`);
  if (run.outputOverflow) return indeterminate(kind, `${kind} probe command exceeded 64 KiB output limit`);
  if (run.spawnError !== undefined) return indeterminate(kind, `${kind} probe command could not start`);
  if (run.signal !== null || run.exitCode === null) {
    return indeterminate(kind, `${kind} probe command did not exit normally`);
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
  const failure = commandObservationFailure(run, "command", timeoutMs);
  if (failure !== undefined) return failure;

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
  const configuredTimeoutMs = probeTimeoutMs(target.probe);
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
    case "http":
      outcome = await probeHttp(target.probe, timeoutMs, activeSignal, options);
      break;
    case "tcp":
      outcome = await probeTcp(target.probe, timeoutMs, activeSignal);
      break;
    case "dns":
      outcome = await probeDns(target.probe, timeoutMs, activeSignal, options);
      break;
    case "launchd":
      outcome = await probeLaunchd(target.probe, timeoutMs, activeSignal, options);
      break;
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
