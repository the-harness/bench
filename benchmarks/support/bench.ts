import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export type BenchMetrics = Record<string, number>;

/** 一个 case 只代表一条用户可感知的路径。 */
export interface BenchCase {
  /** 在所在 bench 文件内稳定且唯一。 */
  readonly id: string;
  /** 进入报告：这个数字代表用户在哪条路径上等待。 */
  readonly measures: string;
  readonly samples?: number;
  readonly captureMetricSamples?: boolean;
  /** 为 true 时每次采样启动独立子进程（用于冷启动与内存隔离）。 */
  readonly isolate?: boolean;
  run(path: string): Promise<BenchMetrics | void> | BenchMetrics | void;
}

export interface BenchDefinition {
  /** 按固定常量生成输入，只跑一次；之后各 case 复用同一份。 */
  readonly seed: (path: string) => Promise<void> | void;
  readonly cases: readonly BenchCase[];
}

export function defineBench(definition: BenchDefinition): BenchDefinition {
  return definition;
}

const MARK = "##bench##";

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

/**
 * bench 文件的入口：由 `benchmarks/run.ts` 在子进程中调用，也支持直接运行后打印一行结果。
 *
 * @param url - 传入 `import.meta.url`，用于判断当前是否被直接执行。
 * @param definition - 该文件的输入生成函数与 case 列表。
 */
export async function main(
  url: string,
  definition: BenchDefinition,
  closeHarness?: () => Promise<void>,
): Promise<void> {
  if (process.argv[1] !== fileURLToPath(url)) return;
  const { values } = parseArgs({
    options: {
      list: { type: "boolean" },
      seed: { type: "boolean" },
      path: { type: "string" },
      case: { type: "string" },
      samples: { type: "string" },
      "single-sample": { type: "boolean" },
    },
  });
  try {
    if (values.list) {
      emit({
        cases: definition.cases.map(({ id, measures, samples, isolate }) => ({
          id,
          measures,
          samples,
          isolate: isolate === true,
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
    if (values["single-sample"]) {
      const baselineRssBytes = process.memoryUsage().rss;
      const start = performance.now();
      const metrics = await item.run(values.path!);
      const elapsedMs = performance.now() - start;
      const durationMs =
        typeof metrics?.durationMs === "number" && Number.isFinite(metrics.durationMs)
          ? metrics.durationMs
          : elapsedMs;
      const peakRssMb = (process.resourceUsage().maxRSS * 1024) / 1024 / 1024;
      const rssDeltaMb = Math.max(0, (process.memoryUsage().rss - baselineRssBytes) / 1024 / 1024);
      emit({
        case: item.id,
        durationMs,
        peakRssMb,
        rssDeltaMb,
        ...(metrics ? { metrics } : {}),
      });
      return;
    }
    emit({
      case: item.id,
      ...(await measure(() => item.run(values.path!), Number(values.samples ?? item.samples ?? 5), item.captureMetricSamples)),
    });
  } catch (error) {
    emit({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exitCode = 1;
  } finally {
    await closeHarness?.();
  }
}

function emit(payload: unknown): void {
  process.stdout.write(`${MARK}${JSON.stringify(payload)}\n`);
}

export function parseChild(stdout: string): Record<string, unknown> {
  const line = stdout.split("\n").find((item) => item.startsWith(MARK));
  if (line === undefined) throw new Error(`no bench payload in child output:\n${stdout}`);
  return JSON.parse(line.slice(MARK.length)) as Record<string, unknown>;
}

export function child(file: string, args: readonly string[]): Record<string, unknown> {
  const result = spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${relative(process.cwd(), file)} exited ${String(result.status)}`);
  return parseChild(result.stdout);
}

export function benchFiles(root: string): string[] {
  return readdirSync(join(root, "benchmarks"), { recursive: true, encoding: "utf8" })
    .filter((item) => item.endsWith(".bench.ts"))
    .map((item) => join(root, "benchmarks", item))
    .sort();
}

export interface ReportRow {
  readonly file: string;
  readonly id: string;
  readonly measures: string;
  readonly samples: number;
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly peakRssMb: number;
  readonly rssDeltaMb?: number;
  readonly metrics?: BenchMetrics;
  readonly metricSamples?: readonly BenchMetrics[];
}

export function summarizeMetrics(samples: readonly (BenchMetrics | undefined)[]): BenchMetrics | undefined {
  const keys = new Set<string>();
  for (const item of samples) {
    if (!item) continue;
    for (const key of Object.keys(item)) keys.add(key);
  }
  if (keys.size === 0) return undefined;
  const out: Record<string, number> = {};
  for (const key of keys) {
    const vals = samples
      .map((item) => item?.[key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (vals.length > 0) out[key] = median(vals);
  }
  return out;
}

async function measure(
  run: () => Promise<BenchMetrics | void> | BenchMetrics | void,
  samples: number,
  captureMetricSamples = false,
): Promise<Omit<ReportRow, "file" | "id" | "measures">> {
  const baselineRssBytes = process.memoryUsage().rss;
  await run();
  let peakSampleRssBytes = Math.max(baselineRssBytes, process.memoryUsage().rss);
  const durations: number[] = [];
  const metricSamples: BenchMetrics[] = [];
  let peakRssBytes = 0;
  for (let index = 0; index < samples; index++) {
    const start = performance.now();
    const metrics = await run();
    const elapsedMs = performance.now() - start;
    durations.push(
      typeof metrics?.durationMs === "number" && Number.isFinite(metrics.durationMs)
        ? metrics.durationMs
        : elapsedMs,
    );
    if (metrics) metricSamples.push(metrics);
    peakSampleRssBytes = Math.max(peakSampleRssBytes, process.memoryUsage().rss);
    peakRssBytes = Math.max(peakRssBytes, process.resourceUsage().maxRSS * 1024);
  }
  const summary = summarizeMetrics(metricSamples);
  return {
    samples,
    medianMs: median(durations),
    minMs: Math.min(...durations),
    maxMs: Math.max(...durations),
    peakRssMb: peakRssBytes / 1024 / 1024,
    rssDeltaMb: Math.max(0, (peakSampleRssBytes - baselineRssBytes) / 1024 / 1024),
    ...(summary ? { metrics: summary } : {}),
    ...(captureMetricSamples ? { metricSamples } : {}),
  };
}

/** 写一份 JSON 报告到 `temp/artifacts/bench/<时间戳>.json`。 */
export function writeReport(rows: readonly ReportRow[], output?: string): string {
  const createdAt = new Date().toISOString();
  const path = output ?? join(process.cwd(), "temp", "artifacts", "bench", `${createdAt.replaceAll(":", "-")}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ createdAt, rows }, null, 2)}\n`);
  return path;
}
