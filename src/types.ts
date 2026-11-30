export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type Priority = "P0" | "P1" | "P2" | "P3" | "P4";

export type HandlerPolicy = "observe" | "deterministic" | "escalate";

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

export type TargetConfig = {
  name: string;
  probe: ProbeSettings;
  recovery?: RecoverySettings;
  verification?: VerificationSettings;
  guardrails?: GuardrailSettings;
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
  updatedAt: string;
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
    handler?: string;
    action?: ActionEvent;
    verification?: VerificationEvent;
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
  target: TargetConfig;
  initialProbe: ProbeEvent;
  executor: ActionExecutor;
  signal?: AbortSignal;
};

export type RecoveryResult = {
  action?: ActionEvent;
  skippedReason?: string;
};

export type RecoveryHandler = {
  readonly name: string;
  recover(context: RecoveryContext): Promise<RecoveryResult>;
};
