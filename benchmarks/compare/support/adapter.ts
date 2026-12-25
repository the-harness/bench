import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { summarizeMetrics, type BenchMetrics } from "../../support/bench.ts";
import type { CompareScale, CompareCaseResult, CompareSampleFailure } from "../types.ts";

export interface AdapterRunResult {
  readonly failure?: Omit<CompareSampleFailure, "sample">;
  readonly durationMs?: number;
  readonly metrics?: Readonly<Record<string, number>>;
}

export interface AdapterCase {
  readonly id: string;
  readonly scale: CompareScale;
  readonly measures: string;
  readonly samples?: number;
  readonly captureMetricSamples?: boolean;
  readonly storagePath?: (basePath: string) => string;
  readonly run: (basePath: string) => Promise<AdapterRunResult | void> | AdapterRunResult | void;
}

export interface AdapterDefinition {
  readonly seed: (basePath: string) => Promise<void> | void;
  readonly cases: readonly AdapterCase[];
}

const MARK = "##bench##";

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

export function pathSizeBytes(targetPath: string): number {
  if (!existsSync(targetPath)) return 0;
  const stat = lstatSync(targetPath);
  if (stat.isFile()) {
    let total = stat.size;
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${targetPath}${suffix}`;
      if (existsSync(sidecar)) total += statSync(sidecar).size;
    }
    return total;
  }
  if (!stat.isDirectory()) return 0;
  let total = 0;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const child = join(targetPath, entry.name);
    if (entry.isDirectory()) total += pathSizeBytes(child);
    else if (entry.isFile()) total += statSync(child).size;
  }
  return total;
}

function emit(payload: unknown): void {
  process.stdout.write(`${MARK}${JSON.stringify(payload)}\n`);
}

export function parseBenchPayload(stdout: string): Record<string, unknown> {
  const line = stdout.split("\n").find((item) => item.startsWith(MARK));
  if (line === undefined) throw new Error(`no bench payload in child output:\n${stdout}`);
  return JSON.parse(line.slice(MARK.length)) as Record<string, unknown>;
}

async function measureCase(item: AdapterCase, basePath: string, samples: number): Promise<CompareCaseResult> {
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("Invalid sample count");
  const sampleFailures: CompareSampleFailure[] = [];
  const warmup = await item.run(basePath);
  if (warmup?.failure) sampleFailures.push({ ...warmup.failure, sample: "warmup" });
  const durations: number[] = [];
  let peakRssBytes = 0;
  const metricSamples: BenchMetrics[] = [];
  for (let index = 0; index < samples; index++) {
    const start = performance.now();
    const result = await item.run(basePath);
    const elapsedMs = performance.now() - start;
    if (result?.failure) {
      sampleFailures.push({ ...result.failure, sample: index + 1 });
      continue;
    }
    const durationMs =
      typeof result?.durationMs === "number" && Number.isFinite(result.durationMs)
        ? result.durationMs
        : elapsedMs;
    durations.push(durationMs);
    if (result?.metrics && typeof result.metrics === "object") {
      metricSamples.push(item.captureMetricSamples ? { ...result.metrics, durationMs } : result.metrics);
    }
    peakRssBytes = Math.max(peakRssBytes, process.resourceUsage().maxRSS * 1024);
  }
  if (sampleFailures.length) {
    return { scale: item.scale, id: item.id, measures: item.measures, samples,
      successfulSamplesMs: durations, sampleFailures };
  }
  const metrics = summarizeMetrics(metricSamples);
  const storageBytes = item.storagePath ? pathSizeBytes(item.storagePath(basePath)) : undefined;
  return {
    scale: item.scale,
    id: item.id,
    measures: item.measures,
    samples,
    samplesMs: durations,
    medianMs: median(durations),
    minMs: Math.min(...durations),
    maxMs: Math.max(...durations),
    peakRssMb: peakRssBytes / 1024 / 1024,
    ...(storageBytes === undefined ? {} : { storageBytes }),
    ...(metrics === undefined ? {} : { metrics }),
    ...(item.captureMetricSamples ? { metricSamples } : {}),
  };
}

export async function runAdapterMain(
  url: string,
  definition: AdapterDefinition,
  cleanup?: () => Promise<void> | void,
): Promise<void> {
  if (process.argv[1] !== fileURLToPath(url)) return;
  const { values } = parseArgs({
    options: {
      list: { type: "boolean" },
      seed: { type: "boolean" },
      path: { type: "string" },
      case: { type: "string" },
      samples: { type: "string" },
    },
  });
  try {
    if (values.list) {
      emit({
        cases: definition.cases.map(({ id, scale, measures, samples }) => ({
          id,
          scale,
          measures,
          samples,
        })),
      });
      return;
    }
    if (values.path === undefined) throw new Error("--path is required");
    if (values.seed) {
      await definition.seed(values.path);
      emit({ seeded: values.path });
      return;
    }
    const item = definition.cases.find((candidate) => candidate.id === values.case);
    if (!item) throw new Error(`unknown case: ${String(values.case)}`);
    const count = Number(values.samples ?? item.samples ?? 5);
    emit(await measureCase(item, values.path, count));
  } catch (error) {
    emit({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exitCode = 1;
  } finally {
    await cleanup?.();
  }
}
