import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { CompareCaseResult, CompareScale, CompareScenario } from "../types.ts";
import { HISTORY_NAVIGATION_CASES, validateHistoryMeasurement } from "../../history-page/navigation.ts";
import { MULTI_SESSION_CASES, sessionIdFor } from "./multi-session.mjs";
import { parseBenchPayload } from "./adapter.ts";

export interface WorkerInvocation {
  readonly command: string;
  readonly prefixArgs?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

function execWorker(
  invocation: WorkerInvocation,
  args: readonly string[],
): Record<string, unknown> {
  const result = spawnSync(invocation.command, [...(invocation.prefixArgs ?? []), ...args], {
    cwd: invocation.cwd,
    env: invocation.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: invocation.timeoutMs ?? 1_800_000,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stdout.split("\n").some((line) => line.startsWith("##bench##"))) {
    const payload = parseBenchPayload(result.stdout);
    if (typeof payload.error === "string") throw new Error(payload.error);
    if (result.status === 0) return payload;
  }
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
    throw new Error(
      `${invocation.command} exited ${String(result.status)}${detail ? `\n${detail.slice(-2000)}` : ""}`,
    );
  }
  return parseBenchPayload(result.stdout);
}

export async function runWorkerAdapter(
  invocation: WorkerInvocation,
  workDir: string,
  samplesOverride?: number,
): Promise<readonly CompareCaseResult[]> {
  const fixturePath = join(workDir, "fixture");
  execWorker(invocation, ["--seed", "--path", fixturePath]);
  const listed = execWorker(invocation, ["--list"]);
  const cases = (listed.cases ?? []) as Array<{ id: string }>;
  const results: CompareCaseResult[] = [];
  for (const item of cases) {
    const args = ["--case", item.id, "--path", fixturePath];
    if (samplesOverride !== undefined) args.push("--samples", String(samplesOverride));
    const measured = execWorker(invocation, args);
    results.push(measured as unknown as CompareCaseResult);
  }
  return results;
}

const requiredScales: Record<CompareScenario, readonly CompareScale[]> = {
  "session-open": ["empty", "240", "5000"],
  "history-page": HISTORY_NAVIGATION_CASES.map(({ scale }) => scale),
  "agent-step": ["step-12-turn", "step-120-turn"],
  "multi-session": MULTI_SESSION_CASES.map(({ scale }) => scale as CompareScale),
  "web-stream-render": ["stream-reply-text", "stream-reply-visible", "stream-reply-visible-unsmoothed"],
};

export function validateCaseResults(
  cases: readonly CompareCaseResult[],
  { implementationId, scenario, samplesOverride }: {
    readonly implementationId: string;
    readonly scenario: CompareScenario;
    readonly samplesOverride?: number;
  },
): void {
  if (samplesOverride !== undefined && (!Number.isSafeInteger(samplesOverride) || samplesOverride < 1)) {
    throw new Error("Invalid sample override");
  }
  const seen = new Set<CompareScale>();
  for (const item of cases) {
    if (seen.has(item.scale)) throw new Error(`Duplicate measurement for ${item.scale}`);
    seen.add(item.scale);
    const multiSpec = MULTI_SESSION_CASES.find(spec => spec.scale === item.scale);
    if ("sampleFailures" in item) {
      const planned = samplesOverride ?? multiSpec?.samples;
      const failures = item.sampleFailures;
      if (!["minimax-code", "codex", "t3code"].includes(implementationId) || scenario !== "multi-session" ||
        !multiSpec || item.id !== multiSpec.id ||
        item.samples !== planned || !Array.isArray(failures) || failures.length < 1 ||
        !Array.isArray(item.successfulSamplesMs) || !item.successfulSamplesMs.every(value => Number.isFinite(value) && value > 0) ||
        Object.keys(item).some(key => !["scale", "id", "measures", "samples", "successfulSamplesMs", "sampleFailures"].includes(key)) ||
        typeof item.measures !== "string" || !item.measures.length) {
        throw new Error(`Invalid classified case failure for ${item.scale}`);
      }
      const sessionIds = new Set(Array.from({ length: multiSpec.sessions }, (_, index) => sessionIdFor(index)));
      const failedSamples = new Set<number | "warmup">();
      for (const failure of failures) {
        if (!failure || failure.reason !== "native-bash-empty-output" ||
          (failure.sample !== "warmup" && (!Number.isSafeInteger(failure.sample) || failure.sample < 1 || failure.sample > item.samples)) ||
          failedSamples.has(failure.sample) || !Array.isArray(failure.sessionIds) || failure.sessionIds.length < 1 ||
          new Set(failure.sessionIds).size !== failure.sessionIds.length ||
          failure.sessionIds.some(id => !sessionIds.has(id)) ||
          Object.keys(failure).some(key => !["sample", "reason", "sessionIds"].includes(key))) {
          throw new Error(`Invalid classified sample failure for ${item.scale}`);
        }
        failedSamples.add(failure.sample);
      }
      if (item.successfulSamplesMs.length + [...failedSamples].filter(sample => sample !== "warmup").length !== planned) {
        throw new Error(`Incomplete classified samples for ${item.scale}`);
      }
      continue;
    }
    const { minMs, medianMs, maxMs, peakRssMb, samples, storageBytes, metrics, metricSamples } = item;
    if (
      !Number.isSafeInteger(samples) || samples < 1 ||
      (samplesOverride !== undefined && samples !== samplesOverride) ||
      (scenario === "multi-session" && (!multiSpec || item.id !== multiSpec.id || samples !== (samplesOverride ?? multiSpec.samples))) ||
      ![minMs, medianMs, maxMs, peakRssMb].every(Number.isFinite) ||
      minMs <= 0 || medianMs < minMs || maxMs < medianMs || peakRssMb <= 0 ||
      (storageBytes !== undefined && (!Number.isSafeInteger(storageBytes) || storageBytes < 0)) ||
      (metrics && !Object.values(metrics).every(Number.isFinite)) ||
      (metricSamples && (metricSamples.length !== samples ||
        !metricSamples.every((sample) => Object.values(sample).every(Number.isFinite))))
    ) {
      throw new Error(`Invalid measurement for ${item.scale}`);
    }
    if (scenario === "history-page") {
      validateHistoryMeasurement(item);
    }
    if (scenario === "web-stream-render" && (!metricSamples || metricSamples.some(sample =>
      ["firstReadableMs", "watchPauseMs", "tailReadableMs"].some(metric => !(sample[metric]! >= 0)) ||
      !(sample.watchProgressCount! >= 2)
    ))) {
      throw new Error(`Invalid visible progress for ${item.scale}`);
    }
  }
  if (scenario === "multi-session" && [...seen].some(scale => !requiredScales[scenario].includes(scale))) {
    throw new Error("Unexpected multi-session measurement scale");
  }
  const missing = requiredScales[scenario].filter((scale) => !seen.has(scale));
  if (missing.length) throw new Error(`Missing measurements for ${missing.join(", ")}`);
}
