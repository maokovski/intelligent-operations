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

export type TargetConfig = {
  name: string;
  probe: ProbeSettings;
  recovery?: RecoverySettings;
  verification?: VerificationSettings;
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

export type IncidentRecord = {
  id: string;
  target: string;
  startedAt: string;
  endedAt: string;
  outcome: IncidentOutcome;
  evidence: {
    initialProbe: ProbeEvent;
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
