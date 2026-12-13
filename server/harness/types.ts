export interface HarnessDiagnostics {
  elapsedMs: number;
  spawned: boolean;
  processExited: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  lastOutputAgoMs: number | null;
  signal: NodeJS.Signals | null;
  spawnErrorCode: string | null;
}

export interface HarnessResult {
  ok: boolean;
  reply: string;
  code: number | null;
  error?: string;
  diagnostics?: HarnessDiagnostics;
}

export interface HarnessRun {
  promise: Promise<HarnessResult>;
  kill(): void;
}

export type PermissionMode = 'full' | 'restricted';

/** Per-run overrides. The harness falls back to its configured values. */
export interface HarnessStartOptions {
  permissions?: PermissionMode;
  sessionId?: string;
  onSessionCreated?: (sessionId: string) => void;
  cwd?: string;
  model?: string;
}

export interface Harness {
  readonly id: string;
  readonly commandModel?: string;
  /** Chat trigger that routes one task to this harness, for example `@opencode`. */
  readonly mention: string;
  listModels?(cwd: string, signal: AbortSignal): Promise<readonly string[] | undefined>;
  start(prompt: string, options?: HarnessStartOptions | string): HarnessRun;
}
