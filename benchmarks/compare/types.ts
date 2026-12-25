export const METHODOLOGY_VERSION = 2;

export type CompareScenario =
  | "session-open"
  | "history-page"
  | "agent-step"
  | "multi-session"
  | "web-stream-render";

export type CompareScale =
  | "empty"
  | "240"
  | "5000"
  | "240-first-page"
  | "240-read-all"
  | "5000-read-all"
  | "page-1-30"
  | "page-9-seq"
  | "page-deep-2500"
  | "history-latest"
  | "history-back-120"
  | "history-back-1000"
  | "history-back-2500"
  | "history-back-4500"
  | "step-12-turn"
  | "step-120-turn"
  | "multi-1"
  | "multi-5"
  | "multi-32"
  | "multi-256"
  | "stream-reply-text"
  | "stream-reply-visible"
  | "stream-reply-visible-unsmoothed";

export interface CompareCaseMeasurement {
  readonly scale: CompareScale;
  readonly id: string;
  readonly measures: string;
  readonly samples: number;
  readonly samplesMs?: readonly number[];
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly peakRssMb: number;
  readonly rssDeltaMb?: number;
  readonly storageBytes?: number;
  readonly metrics?: Record<string, number>;
  readonly metricSamples?: readonly Record<string, number>[];
}

export interface CompareSampleFailure {
  readonly sample: number | "warmup";
  readonly reason: "native-bash-empty-output";
  readonly sessionIds: readonly string[];
}

export interface CompareCaseFailure {
  readonly scale: CompareScale;
  readonly id: string;
  readonly measures: string;
  readonly samples: number;
  readonly successfulSamplesMs: readonly number[];
  readonly sampleFailures: readonly CompareSampleFailure[];
}

export type CompareCaseResult = CompareCaseMeasurement | CompareCaseFailure;

export interface CompareImplementationResult {
  readonly id: string;
  readonly name: string;
  readonly runtime: string;
  readonly storage: string;
  readonly note?: string;
  readonly refCommit?: string;
  readonly status: "ok" | "partial" | "skipped" | "error";
  readonly error?: string;
  readonly cases: readonly CompareCaseMeasurement[];
  readonly caseFailures?: readonly CompareCaseFailure[];
}

export interface CompareHostInfo {
  readonly platform: string;
  readonly arch: string;
  readonly cpus: number;
  readonly cpuModel: string;
  readonly memoryGb: number;
  readonly nodeVersion: string;
  readonly bunVersion?: string;
  readonly rustVersion?: string;
}

export interface CompareReport {
  readonly scenario: CompareScenario;
  readonly methodologyVersion: number;
  readonly createdAt: string;
  readonly commitSha: string;
  readonly host: CompareHostInfo;
  readonly results: readonly CompareImplementationResult[];
}

export interface HarnessHistoryEntry {
  readonly methodologyVersion: number;
  readonly commitSha: string;
  readonly committedAt: string;
  readonly emptyMs: number;
  readonly turn240Ms: number;
  readonly turn5000Ms: number;
  readonly scalingRatio: number;
  readonly emptyRssMb: number;
  readonly turn5000RssMb: number;
  readonly deltaRssMb: number;
}

export interface HarnessHistoryFile {
  readonly entries: readonly HarnessHistoryEntry[];
}

export interface CompareAdapterSpec {
  readonly id: string;
  readonly name: string;
  readonly runtime: string;
  readonly storage: string | ((scenario: CompareScenario) => string);
  readonly note?: string;
  readonly submodulePath?: string;
  readonly isPrepared?: (context: { readonly root: string; readonly env: NodeJS.ProcessEnv }) => boolean;
  readonly prepare?: (context: PrepareContext) => void | Promise<void>;
  readonly run: (context: AdapterRunContext) => Promise<readonly CompareCaseResult[]>;
}

export interface PrepareContext {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly exec: (
    command: string,
    args: readonly string[],
    options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
  ) => string;
}

export interface AdapterRunContext {
  readonly root: string;
  readonly workDir: string;
  readonly scenario: CompareScenario;
  readonly samplesOverride?: number;
  readonly env: NodeJS.ProcessEnv;
}
