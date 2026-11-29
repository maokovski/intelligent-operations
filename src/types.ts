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
};

export type VerificationEvent = {
  ok: boolean;
  attempts: number;
  at: string;
  observed: ProbeEvent[];
};

export type IncidentOutcome = "healthy" | "recovered" | "escalated";

export type IncidentRecord = {
  id: string;
  target: string;
  startedAt: string;
  endedAt: string;
  outcome: IncidentOutcome;
  evidence: {
    initialProbe: ProbeEvent;
    action?: ActionEvent;
    verification?: VerificationEvent;
    reason?: string;
  };
};
