import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { request } from "node:http";
import { parseArgs } from "node:util";

const checks = {
  "peer-ssh-tcp": { observer: "peer", kind: "tcp" },
  "local-ssh-tcp": { observer: "target", kind: "tcp" },
  "local-tailnet-service": { observer: "target", kind: "launchd" },
} as const;
type CheckId = keyof typeof checks;
const verdicts = ["healthy", "unhealthy", "indeterminate"] as const;
const freshnessValues = ["fresh", "missing", "stale", "future"] as const;
const freshnessMs = 5 * 60_000;
const maxReportBytes = 16 * 1024;
const defaultModel = "qwen3.5:4b-q4_K_M";
const systemPrompt = "Choose one read-only SSH diagnostic check from nextChecks, or stop. " +
  "Observations describe only TCP reachability or local service state, never SSH identity or login. " +
  "Indeterminate evidence does not prove a failure. Choose the available check that best " +
  "distinguishes an unreachable local listener from a peer path problem, or refresh missing peer evidence. " +
  "Return a JSON object with exactly one field, checkId. Use a listed ID or null to stop.";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function member<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function validCheck(value: unknown): value is Record<string, unknown> & { id: CheckId; observer: string; kind: string } {
  if (!object(value) || typeof value.id !== "string" || !Object.hasOwn(checks, value.id)) return false;
  const check = checks[value.id as CheckId];
  return value.observer === check.observer && value.kind === check.kind;
}

function utcTime(value: unknown): number {
  if (typeof value !== "string" || value.length !== 24) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : Number.NaN;
}

function invalidReport(): never {
  throw new Error("Invalid SSH diagnosis report.");
}

function projectReport(value: unknown) {
  if (!object(value) || value.schemaVersion !== 1 || value.goal !== "ssh-reachability" ||
      !member(verdicts, value.verdict) || !Array.isArray(value.observations) ||
      value.observations.length !== Object.keys(checks).length || !Array.isArray(value.nextChecks) ||
      value.nextChecks.length > Object.keys(checks).length) invalidReport();
  const generatedAt = utcTime(value.generatedAt);
  if (!Number.isFinite(generatedAt)) invalidReport();
  let expiresAt = generatedAt + freshnessMs;
  const seen = new Set<CheckId>();
  const observations = value.observations.map((entry: unknown) => {
    if (!object(entry) || !validCheck(entry) || seen.has(entry.id) ||
        !member(verdicts, entry.verdict) || !member(freshnessValues, entry.freshness)) invalidReport();
    seen.add(entry.id);
    const ms = utcTime(entry.observedAt);
    if (entry.freshness === "missing" ? entry.observedAt !== null : !Number.isFinite(ms)) invalidReport();
    const expected = entry.observedAt === null ? "missing"
      : ms > generatedAt ? "future"
      : generatedAt - ms > freshnessMs ? "stale" : "fresh";
    if (entry.freshness !== expected || (expected !== "fresh" && entry.verdict !== "indeterminate")) invalidReport();
    if (expected === "fresh") expiresAt = Math.min(expiresAt, ms + freshnessMs);
    return { id: entry.id, ...checks[entry.id], verdict: entry.verdict, freshness: entry.freshness };
  });
  const peer = observations.find(({ id }) => id === "peer-ssh-tcp");
  if (peer?.verdict !== value.verdict) invalidReport();

  seen.clear();
  const nextChecks = value.nextChecks.map((entry: unknown) => {
    if (!validCheck(entry) || seen.has(entry.id)) invalidReport();
    const observation = observations.find(({ id }) => id === entry.id);
    const eligible = value.verdict === "indeterminate" ? entry.id === "peer-ssh-tcp"
      : value.verdict === "unhealthy" && entry.id !== "peer-ssh-tcp" && observation?.verdict === "indeterminate";
    if (!eligible) invalidReport();
    seen.add(entry.id);
    return { id: entry.id, ...checks[entry.id] };
  });

  // Send fixed identifiers and enums only. Exact times, free text, and input paths stay with the operator.
  return { generatedAt, expiresAt, verdict: value.verdict, observations, nextChecks };
}

async function readReport(path: string) {
  // O_NONBLOCK lets the file-type check reject a FIFO without waiting for a writer.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxReportBytes) invalidReport();
    const buffer = Buffer.alloc(maxReportBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxReportBytes) invalidReport();
    return projectReport(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))));
  } finally {
    await file.close();
  }
}

function localOllama(
  port: number,
  path: "/api/status" | "/api/show" | "/api/chat",
  body: object | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    // A single-use local agent avoids environmental proxy settings. http.request does not follow redirects.
    const req = request({
      hostname: "127.0.0.1",
      port,
      path,
      agent: false,
      method: data === undefined ? "GET" : "POST",
      signal,
      ...(data === undefined ? {} : {
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      }),
    }, (res) => {
      res.on("error", reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error("Ollama unavailable"));
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new SyntaxError("Ollama response exceeded size limit"));
          res.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      res.once("end", () => {
        try {
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        } catch {
          reject(new SyntaxError("Invalid Ollama JSON"));
        }
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

function advice(reason: string, check: { id: CheckId; observer: string; kind: string } | null = null) {
  return {
    schemaVersion: 1, goal: "ssh-reachability", decision: check === null ? "stop" : "check", check, reason,
  };
}

async function advise(report: Awaited<ReturnType<typeof readReport>>, port: number, model: string, timeoutMs: number) {
  const now = Date.now();
  if (report.generatedAt > now || report.expiresAt < now) return advice("refresh_report");
  if (report.verdict === "healthy") return advice("already_reachable");
  const { nextChecks, observations } = report;
  if (nextChecks.length === 0) return advice("no_candidates");
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    // Confirm cloud is disabled before sending any evidence. The :local source
    // also blocks cloud-backed aliases at inference time, even if retagged after /api/show.
    const status = await localOllama(port, "/api/status", undefined, 16 * 1024, signal);
    if (!object(status) || !object(status.cloud) || status.cloud.disabled !== true) {
      return advice("ollama_locality_unverified");
    }
    const localModel = `${model}:local`;
    const details = await localOllama(port, "/api/show", { model: localModel }, 256 * 1024, signal);
    if (!object(details) || details.remote_host !== undefined || details.remote_model !== undefined ||
        !object(details.details) || details.details.format !== "gguf") return advice("model_not_local");
    if (report.expiresAt < Date.now()) return advice("refresh_report");
    const chat = await localOllama(port, "/api/chat", {
      model: localModel, stream: false, think: false, options: { temperature: 0, num_ctx: 4096, num_predict: 128 },
      format: {
        type: "object",
        properties: { checkId: { enum: [null, ...nextChecks.map(({ id }) => id)] } },
        required: ["checkId"],
        additionalProperties: false,
      },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify({ observations, nextChecks }) },
      ],
    }, 16 * 1024, signal);
    if (report.expiresAt < Date.now()) return advice("refresh_report");
    if (!object(chat) || chat.done !== true || chat.done_reason !== "stop" ||
        chat.remote_host !== undefined || chat.remote_model !== undefined || !object(chat.message) ||
        chat.message.role !== "assistant" || typeof chat.message.content !== "string" ||
        (chat.message.tool_calls !== undefined &&
         (!Array.isArray(chat.message.tool_calls) || chat.message.tool_calls.length !== 0))) {
      return advice("invalid_ollama_response");
    }
    const selected: unknown = JSON.parse(chat.message.content);
    if (!object(selected) || Object.keys(selected).length !== 1 || !Object.hasOwn(selected, "checkId")) {
      return advice("invalid_ollama_response");
    }
    if (selected.checkId === null) return advice("model_stopped");
    const check = nextChecks.find(({ id }) => id === selected.checkId);
    return check === undefined ? advice("invalid_ollama_response") : advice("model_selected", check);
  } catch (error) {
    if (signal.aborted) return advice("ollama_timeout");
    return advice(error instanceof SyntaxError ? "invalid_ollama_response" : "ollama_unavailable");
  }
}

function positiveInteger(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new Error();
  return Number(raw);
}

async function main() {
  let values;
  let port: number;
  let timeoutMs: number;
  let model: string;
  try {
    ({ values } = parseArgs({
      options: {
        report: { type: "string" }, port: { type: "string" }, model: { type: "string" }, timeout: { type: "string" },
      },
    }));
    port = positiveInteger(values.port, 11434, 65_535);
    timeoutMs = positiveInteger(values.timeout, 45_000, 60_000);
    model = values.model ?? defaultModel;
    if (!/^[\w.-]{1,64}(?::[\w.-]{1,64})?$/.test(model) || /(?:^|[-:])cloud(?:$|[-:])/i.test(model) ||
        !values.report) throw new Error();
  } catch {
    process.stderr.write("Usage: node src/advise-ssh.ts --report <file> [--port <n>] [--model <local-tag>] [--timeout <ms>]\n");
    return 2;
  }

  let report;
  try {
    report = await readReport(values.report);
  } catch {
    process.stderr.write("Could not read a valid SSH diagnosis report.\n");
    return 2;
  }
  const result = await advise(report, port, model, timeoutMs);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return ["ollama_timeout", "ollama_unavailable", "invalid_ollama_response", "model_not_local", "ollama_locality_unverified"]
    .includes(result.reason)
    ? 1 : 0;
}

process.exitCode = await main();
