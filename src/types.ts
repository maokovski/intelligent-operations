import type { BusinessTest } from "./tools/registry.ts";
export type { BusinessTest } from "./tools/registry.ts";

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type Priority = "P0" | "P1" | "P2" | "P3" | "P4";

export type HandlerPolicy = "observe" | "deterministic" | "local-agent" | "escalate";

export type LifecycleState =
  | "idle"
  | "suspected"
  | "routing"
  | "executing"
  | "verifying"
  | "cooldown"
  | "escalated";

export type LeafProbeKind = "http" | "tcp" | "launchd" | "interface" | "dns" | "command";
export type ProbeKind = LeafProbeKind | "composite";

export type JsonFieldCheck = {
  path: string[];
  equals: string | number | boolean | null;
};

export type HttpProbeSettings = {
  kind?: "http";
  url: string;
  method?: "GET" | "HEAD";
  timeoutMs?: number;
  expectedStatus?: number;
  jsonEquals?: JsonFieldCheck[];
  intervalMs?: number;
};

export type HttpReadRequest = Pick<HttpProbeSettings, "url" | "method"> & {
  timeoutMs: number;
  readBodyForStatus?: number;
};

export type HttpTestConditions = Pick<HttpProbeSettings, "expectedStatus" | "jsonEquals">;

type HttpReadFailure = { unavailable: boolean; error: string };

export type HttpBodyEvidence =
  | { state: "not-requested" | "missing" | "too-large" }
  | { state: "complete"; bytes: Uint8Array }
  | ({ state: "failed" } & HttpReadFailure);

// Volatile input to a test. Only the reduced ProbeEvent reaches state and incident records.
export type LocalEvidenceKind = "http" | "tcp" | "launchd" | "interface";

export type LocalEvidence<Kind extends LocalEvidenceKind> = {
  id: string;
  kind: Kind;
  target: string;
  observer: "local";
  at: string;
  latencyMs: number;
};

export type HttpEvidence = LocalEvidence<"http"> & (
  | { received: true; status: number; body: HttpBodyEvidence }
  | ({ received: false; status?: never } & HttpReadFailure)
);

export type TcpProbeSettings = {
  kind: "tcp";
  host: string;
  port: number;
  timeoutMs?: number;
  intervalMs?: number;
};

export type TcpObservation =
  | { outcome: "connected" }
  | { outcome: "refused" | "timed-out" | "connection-failed" | "unobserved"; error: string };

export type TcpEvidence = LocalEvidence<"tcp"> & TcpObservation;

export type LaunchdProbeSettings = {
  kind: "launchd";
  label: string;
  domain?: string;
  requireRunning?: boolean;
  timeoutMs?: number;
  intervalMs?: number;
};

export type LaunchdEvidence = LocalEvidence<"launchd"> & (
  | { outcome: "loaded"; state?: string; pid?: number }
  | { outcome: "missing"; exitCode: number }
  | { outcome: "unobserved"; error: string }
);

export type InterfaceProbeSettings = {
  kind: "interface";
  interface: string;
  requireIpv4?: boolean;
  timeoutMs?: number;
  intervalMs?: number;
};

export type InterfaceFlags = {
  up: boolean;
  running: boolean;
  linkStatus?: "active" | "inactive" | "other";
  hasIpv4: boolean;
};

export type InterfaceEvidence = LocalEvidence<"interface"> & (
  | ({ source: "ifconfig"; outcome: "observed" } & InterfaceFlags)
  | { source: "address-list"; outcome: "observed"; hasIpv4: boolean }
  | { source: "ifconfig"; outcome: "absent"; exitCode: number }
  | { source: "address-list"; outcome: "absent" }
  | { source: "ifconfig" | "address-list"; outcome: "unobserved"; error: string; summary?: string; status?: number }
);

export type DnsProbeSettings = {
  kind: "dns";
  hostname: string;
  family?: 4 | 6;
  timeoutMs?: number;
  intervalMs?: number;
};

export type CommandProbeSettings = {
  kind: "command";
  argv: string[];
  expectedExitCode?: number;
  matchStdout?: string;
  timeoutMs?: number;
  intervalMs?: number;
};

export type LeafProbeSettings =
  | HttpProbeSettings
  | TcpProbeSettings
  | LaunchdProbeSettings
  | InterfaceProbeSettings
  | DnsProbeSettings
  | CommandProbeSettings;

export type CompositeProbeSettings = {
  kind: "composite";
  mode: "all" | "any";
  intervalMs?: number;
  checks: { id: string; probe: LeafProbeSettings }[];
};

export type ProbeSettings = LeafProbeSettings | CompositeProbeSettings;

export type RecoverySettings = {
  kind: "restart";
  timeoutMs?: number;
} & (
  | { allowed: boolean; executable: string; args: string[] }
  | { allowed: false; executable?: never; args?: never }
);

export type VerificationSettings = {
  attempts?: number;
  delayMs?: number;
  probe?: LeafProbeSettings;
};

export type GuardrailSettings = {
  confirmFailures?: number;
  cooldownMs?: number;
  maxAttempts?: number;
  windowMs?: number;
};

export type EscalateOutcome = "escalated" | "unknown";

export type PolicySettings = {
  severity?: Severity;
  priority?: Priority;
  handler?: HandlerPolicy;
  escalateOn?: EscalateOutcome[];
};

export type TargetConfig = {
  name: string;
  probe: ProbeSettings;
  dependsOn?: string[];
  recovery?: RecoverySettings;
  verification?: VerificationSettings;
  guardrails?: GuardrailSettings;
  policy?: PolicySettings;
};

export type Config = {
  targets: TargetConfig[];
  businesses?: BusinessConfig[];
};

export type BusinessConfig = {
  name: string;
  mode: CompositeProbeSettings["mode"];
  checks: { id: string; target: string; test: BusinessTest }[];
  write?: { target: string; when: string };
};

export type ProbeVerdict = "healthy" | "unhealthy" | "indeterminate";

export type WriteConfirmation = "required" | "not-needed" | "indeterminate";

export type WriteResult = {
  action: "not-started" | "completed" | "failed" | "unknown";
  reason?: "out-of-scope" | "guard-blocked" | "no-longer-needed" | "prerequisites-indeterminate" | "action-review-required";
  actionAt?: string;
  verification?: { verdict: ProbeVerdict; source: string; at: string; reference?: string };
  incidentId?: string;
  incidentOutcome?: IncidentOutcome;
};

export type CompositeProbeEvidence = {
  mode: CompositeProbeSettings["mode"];
  verdict: ProbeVerdict;
  at: string;
  checks: { id: string; kind: LeafProbeKind; verdict: ProbeVerdict; at: string; status?: number }[];
};

export type ProbeEvent = {
  ok: boolean;
  /** The observation could not establish whether the target met its health contract. */
  indeterminate?: true;
  kind?: ProbeKind;
  status?: number;
  summary?: string;
  error?: string;
  latencyMs: number;
  at: string;
  composite?: CompositeProbeEvidence;
};

export type ProbeAssessment = ProbeEvent & {
  evidenceId: string;
  verdict: ProbeVerdict;
};

export type ActionEvent = {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  at: string;
  error?: string;
  uncertain: boolean;
  /** The executor confirmed that the recovery child did not start. */
  notStarted?: true;
  outputTruncated?: boolean;
  skipped?: boolean;
};

export type VerificationEvent = {
  ok: boolean;
  attempts: number;
  at: string;
  observed: ProbeEvent[];
};

export type HealthObservation = {
  verdict: ProbeVerdict;
  at: string;
  kind: ProbeKind;
  source: "watch" | "handle" | "business";
  probeId: string;
  statusCode?: number;
  errorSummary?: "probe-indeterminate" | "health-condition-failed";
  errorCode?: string;
};

export type IncidentOutcome = "healthy" | "stopped" | "recovered" | "resolved_externally" | "escalated" | "unknown";

export type ClassificationDecision =
  | "healthy"
  | "indeterminate"
  | "paused"
  | "suppressed"
  | "suspected"
  | "cooldown"
  | "budget_exhausted"
  | "unknown_guard"
  | "confirmed";

export type ClassificationEvidence = {
  decision: ClassificationDecision;
  reason: string;
  consecutiveFailures: number;
  attemptsInWindow: number;
  openIncidentId?: string;
  pausedUntil?: string;
};

export type TargetState = {
  target: string;
  lifecycle: LifecycleState;
  consecutiveFailures: number;
  openIncidentId?: string;
  cooldownUntil?: string;
  pausedUntil?: string;
  attemptTimestamps: string[];
  /** Also written before execution so an interrupted handler leaves evidence of possible side effects. */
  lastUnknownAt?: string;
  /** A potentially executed action requires explicit review before the target can be written again. */
  actionReviewRequiredAt?: string;
  lastStartFailure?: string;
  lastProbeAt?: string;
  lastHealthObservation?: HealthObservation;
  lastVerificationObservation?: HealthObservation;
  lastCompositeProbe?: CompositeProbeEvidence;
  lastOutcome?: IncidentOutcome;
  lastAlertedIncidentId?: string;
  lastAlertedOutcome?: EscalateOutcome;
  updatedAt: string;
};

export type RouteDecision = {
  route: HandlerPolicy;
  severity: Severity;
  priority: Priority;
  reason: string;
};

export type AlertRecord = {
  id: string;
  incidentId: string;
  target: string;
  severity: Severity;
  priority: Priority;
  outcome: IncidentOutcome;
  reason: string;
  createdAt: string;
  status: "pending" | "resolved" | "sent";
};

export type AlertNotifier = {
  enqueue(alert: AlertRecord): Promise<string>;
  resolve?(target: string, incidentId: string): Promise<void>;
};

export type IncidentRecord = {
  id: string;
  target: string;
  startedAt: string;
  endedAt: string;
  outcome: IncidentOutcome;
  evidence: {
    initialProbe?: ProbeEvent;
    dependencyCheck?: {
      parent: string;
      probe: ProbeEvent;
    };
    classification?: ClassificationEvidence;
    recoveryConfirmation?: WriteConfirmation;
    route?: RouteDecision;
    handler?: string;
    action?: ActionEvent;
    actionReviewRequiredAt?: string;
    verification?: VerificationEvent;
    alertId?: string;
    resolvedIncidentId?: string;
    reason?: string;
  };
};

export type CommandProbeRunResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  outputOverflow?: true;
};

export type ProbeOptions = {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  dnsLookupImpl?: (
    hostname: string,
    options: { family?: 4 | 6; all: true },
  ) => Promise<Array<{ address: string; family: number }>>;
  commandRunner?: (
    argv: readonly string[],
    options: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandProbeRunResult>;
  platform?: NodeJS.Platform;
  networkInterfacesImpl?: () => Record<
    string,
    Array<{ address: string; family: string | number; internal: boolean }> | undefined
  >;
};

export type ProbeFn = (target: TargetConfig, options?: ProbeOptions) => Promise<ProbeEvent>;

export type ActionExecutionOptions = {
  signal?: AbortSignal;
};

export type RestartActionTarget = Pick<TargetConfig, "name" | "recovery">;

export type ActionExecutor = {
  execute(target: TargetConfig, options?: ActionExecutionOptions): Promise<ActionEvent>;
};

export type RecoveryContext = {
  incidentId?: string;
  target: TargetConfig;
  initialProbe: ProbeEvent;
  state?: TargetState;
  classification?: ClassificationEvidence;
  route?: RouteDecision;
  executor: ActionExecutor;
  signal?: AbortSignal;
};

export type RouterFn = (
  target: TargetConfig,
  context?: { state: TargetState; classification: ClassificationEvidence },
) => RouteDecision;

export type RecoveryResult = {
  action?: ActionEvent;
  skippedReason?: string;
};

export type RecoveryHandler = {
  readonly name: string;
  recover(context: RecoveryContext): Promise<RecoveryResult>;
};
