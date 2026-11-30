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

export type ProbeSettings = {
  url: string;
  method?: "GET" | "HEAD";
  timeoutMs?: number;
  expectedStatus?: number;
  intervalMs?: number;
};

export type RecoverySettings = {
  kind: "restart";
  allowed: boolean;
  command: string;
  timeoutMs?: number;
};

export type VerificationSettings = {
  attempts?: number;
  delayMs?: number;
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
  recovery?: RecoverySettings;
  verification?: VerificationSettings;
  guardrails?: GuardrailSettings;
  policy?: PolicySettings;
};

export type Config = {
  targets: TargetConfig[];
};

export type ProbeEvent = {
  ok: boolean;
  status?: number;
  error?: string;
  latencyMs: number;
  at: string;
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
  skipped?: boolean;
};

export type VerificationEvent = {
  ok: boolean;
  attempts: number;
  at: string;
  observed: ProbeEvent[];
};

export type IncidentOutcome = "healthy" | "stopped" | "recovered" | "escalated" | "unknown";

export type ClassificationDecision =
  | "healthy"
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
};

export type TargetState = {
  target: string;
  lifecycle: LifecycleState;
  consecutiveFailures: number;
  openIncidentId?: string;
  cooldownUntil?: string;
  attemptTimestamps: string[];
  lastUnknownAt?: string;
  lastProbeAt?: string;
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
  status: "pending";
};

export type AlertNotifier = {
  enqueue(alert: AlertRecord): Promise<string>;
};

export type IncidentRecord = {
  id: string;
  target: string;
  startedAt: string;
  endedAt: string;
  outcome: IncidentOutcome;
  evidence: {
    initialProbe?: ProbeEvent;
    classification?: ClassificationEvidence;
    route?: RouteDecision;
    handler?: string;
    action?: ActionEvent;
    verification?: VerificationEvent;
    alertId?: string;
    reason?: string;
  };
};

export type ProbeOptions = {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

export type ProbeFn = (target: TargetConfig, options?: ProbeOptions) => Promise<ProbeEvent>;

export type ActionExecutionOptions = {
  signal?: AbortSignal;
};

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
