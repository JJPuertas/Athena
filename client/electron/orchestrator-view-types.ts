// The only orchestrator data that can cross the preload boundary. No workspace,
// PTY output, provider conversation identifiers, queue payloads or file contents.
export type OrchestratorStage = "intent" | "queued" | "writing" | "written" | "failed" | "uncertain";
export type OrchestratorDeliveryView = {
  key: string;
  stage: OrchestratorStage;
  attempts: number;
  canRetry: boolean;
};

export type OrchestratorWorkerView = {
  role: string;
  paneId: string;
  attempt: string;
  affected: number;
  canStop: boolean;
  lastSignal: string | null;
  question: string | null;
};

export type OrchestratorTaskView = {
  file: string;
  role: string;
  worker: string;
  provider: string;
  state: string;
  label: string;
  fileIssue: string | null;
  objective: string;
  model: string | null;
  confirmedModel: string | null;
  effort: string | null;
  attempt: string | null;
  question: string | null;
  delivery: OrchestratorStage | null;
  publication: string | null;
  sha256: string | null;
  dependencies: string[];
  lastSignal: string | null;
  edits: string[];
  evidence: string;
  conclusion: string;
  files: string;
  tests: string;
  blockers: string;
  verification: string;
  discriminatingTest: string;
  verdict: string | null;
  decision: string;
  verified: boolean;
  handover: string | null;
  canRestore: boolean;
  canAbandon: boolean;
};

export type OrchestratorSnapshot = {
  paneId: string;
  coordinator: string;
  mailboxId: string;
  revision: number;
  objective: string;
  limits: string;
  acceptance: string;
  paused: boolean;
  recovery: string | null;
  limit: number;
  occupied: number;
  verified: number;
  total: number;
  waiting: number;
  questions: number;
  lastSignal: string | null;
  workers: OrchestratorWorkerView[];
  tasks: OrchestratorTaskView[];
  deliveries: OrchestratorDeliveryView[];
  events: { at: string; text: string; file?: string }[];
};

export type OrchestratorAction = Pick<OrchestratorSnapshot, "paneId" | "mailboxId" | "revision"> & (
  | { kind: "pause" | "resume" }
  | { kind: "retry"; key: string }
  | { kind: "prepare" | "restore"; file: string }
  | { kind: "abandon"; file: string; attempt: string }
  | { kind: "stop" | "inspect"; role: string; workerPaneId: string; attempt: string }
);
