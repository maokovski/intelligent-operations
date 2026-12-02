import { request } from "node:http";

const checkIdPattern = /^[a-z][a-z0-9-]{0,63}$/;
const modelTagPattern = /^[\w.-]{1,64}(?::[\w.-]{1,64})?$/;
const maxChecks = 32;
const systemPrompt = "Choose one registered read-only diagnostic check from candidates, or stop. " +
  "Each observation contains a check ID and a verdict. Indeterminate does not establish failure. " +
  "Prefer an available check that could clarify a remaining uncertainty. " +
  "Return exactly one JSON field, checkId, using a listed candidate ID or null.";

type Verdict = "healthy" | "unhealthy" | "indeterminate";
type Observation = { id: string; verdict: Verdict };
type OllamaInput = {
  observations: readonly Observation[];
  candidates: readonly string[];
};
type OllamaOptions = {
  port?: number;
  model?: string;
  timeoutMs?: number;
};
type OllamaErrorCode =
  | "invalid-input"
  | "locality-unverified"
  | "invalid-response"
  | "unavailable"
  | "timeout"
  | "cancelled";

export class OllamaChooserError extends Error {
  readonly code: OllamaErrorCode;

  constructor(code: OllamaErrorCode) {
    super("Local Ollama chooser: " + code);
    this.name = "OllamaChooserError";
    this.code = code;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectInput(input: OllamaInput): OllamaInput {
  if (!object(input) || !Array.isArray(input.observations) || input.observations.length > maxChecks ||
      !Array.isArray(input.candidates) || input.candidates.length > maxChecks) {
    throw new OllamaChooserError("invalid-input");
  }

  // Rebuild the payload from known fields so extra evidence cannot enter the prompt.
  const observations = Array.from(input.observations, (entry: unknown): Observation => {
    if (!object(entry) || typeof entry.id !== "string" || !checkIdPattern.test(entry.id) ||
        (entry.verdict !== "healthy" && entry.verdict !== "unhealthy" && entry.verdict !== "indeterminate")) {
      throw new OllamaChooserError("invalid-input");
    }
    return { id: entry.id, verdict: entry.verdict };
  });
  const candidates = Array.from(input.candidates, (id: unknown) => {
    if (typeof id !== "string" || !checkIdPattern.test(id)) {
      throw new OllamaChooserError("invalid-input");
    }
    return id;
  });
  if (new Set(candidates).size !== candidates.length ||
      new Set(observations.map(({ id }) => id)).size !== observations.length) {
    throw new OllamaChooserError("invalid-input");
  }
  return { observations, candidates };
}

function requestLocal(
  port: number,
  path: "/api/status" | "/api/show" | "/api/chat",
  body: object | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    // A fresh direct agent bypasses proxy environment settings. node:http does not follow redirects.
    const req = request({
      hostname: "127.0.0.1",
      port,
      path,
      signal,
      agent: false,
      method: data === undefined ? "GET" : "POST",
      ...(data === undefined ? {} : {
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      }),
    }, (res) => {
      res.on("error", reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new OllamaChooserError("unavailable"));
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new OllamaChooserError("invalid-response"));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once("end", () => {
        try {
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        } catch {
          reject(new OllamaChooserError("invalid-response"));
        }
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

function selectCandidate(envelope: unknown, candidates: readonly string[]): string | null {
  if (!object(envelope) || envelope.done !== true || envelope.done_reason !== "stop" ||
      Object.hasOwn(envelope, "remote_host") || Object.hasOwn(envelope, "remote_model") ||
      !object(envelope.message) || envelope.message.role !== "assistant" ||
      typeof envelope.message.content !== "string" ||
      (envelope.message.tool_calls !== undefined &&
        (!Array.isArray(envelope.message.tool_calls) || envelope.message.tool_calls.length !== 0))) {
    throw new OllamaChooserError("invalid-response");
  }

  let selected: unknown;
  try {
    selected = JSON.parse(envelope.message.content);
  } catch {
    throw new OllamaChooserError("invalid-response");
  }
  if (!object(selected) || Object.keys(selected).length !== 1 || !Object.hasOwn(selected, "checkId")) {
    throw new OllamaChooserError("invalid-response");
  }
  if (selected.checkId === null) return null;
  if (typeof selected.checkId !== "string" || !candidates.includes(selected.checkId)) {
    throw new OllamaChooserError("invalid-response");
  }
  return selected.checkId;
}

/** The caller supplies registered IDs and owns all execution and fallback decisions. */
export function createOllamaChooser(options: OllamaOptions = {}) {
  const { port = 11434, model = "qwen3.5:4b-q4_K_M", timeoutMs = 45_000 } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65_535 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      typeof model !== "string" || !modelTagPattern.test(model) || /(?:^|[-:])cloud(?:$|[-:])/i.test(model)) {
    throw new OllamaChooserError("invalid-input");
  }
  const localModel = model + ":local";

  return async (input: OllamaInput, signal: AbortSignal): Promise<string | null> => {
    if (signal.aborted) throw new OllamaChooserError("cancelled");
    const { observations, candidates } = projectInput(input);
    if (candidates.length === 0) return null;
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout]);

    try {
      // Probe locality each time before sending evidence. The source suffix also constrains a retagged model.
      const status = await requestLocal(port, "/api/status", undefined, 16 * 1024, requestSignal);
      if (!object(status) || !object(status.cloud) || status.cloud.disabled !== true) {
        throw new OllamaChooserError("locality-unverified");
      }
      const modelInfo = await requestLocal(port, "/api/show", { model: localModel }, 256 * 1024, requestSignal);
      if (!object(modelInfo) || Object.hasOwn(modelInfo, "remote_host") || Object.hasOwn(modelInfo, "remote_model") ||
          !object(modelInfo.details) || modelInfo.details.format !== "gguf") {
        throw new OllamaChooserError("locality-unverified");
      }
      const reply = await requestLocal(port, "/api/chat", {
        model: localModel,
        stream: false,
        think: false,
        options: { temperature: 0, num_ctx: 4096, num_predict: 128 },
        format: {
          type: "object",
          properties: { checkId: { enum: [null, ...candidates] } },
          required: ["checkId"],
          additionalProperties: false,
        },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: JSON.stringify({ observations, candidates }) },
        ],
      }, 16 * 1024, requestSignal);
      requestSignal.throwIfAborted();
      return selectCandidate(reply, candidates);
    } catch (error) {
      // Keep server bodies and raw transport exceptions away from diagnostic records.
      if (signal.aborted) throw new OllamaChooserError("cancelled");
      if (timeout.aborted) throw new OllamaChooserError("timeout");
      if (error instanceof OllamaChooserError) throw error;
      throw new OllamaChooserError("unavailable");
    }
  };
}
