import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  benchFiles,
  child,
  median,
  summarizeMetrics,
  writeReport,
  type BenchMetrics,
  type ReportRow,
} from "./support/bench.ts";

const { values } = parseArgs({
  options: {
    filter: { type: "string" },
    samples: { type: "string" },
    json: { type: "string" },
  },
});

const root = process.cwd();
const fixtures = mkdtempSync(join(tmpdir(), "harness-bench-"));
const rows: ReportRow[] = [];

function formatMetrics(metrics: BenchMetrics | undefined): string {
  if (!metrics) return "—";
  return Object.entries(metrics)
    .map(([k, v]) => `${k}=${Number.isInteger(v) ? String(v) : v.toFixed(1)}`)
    .join(", ");
}

function runIsolated(file: string, id: string, path: string, samples: number): {
  samples: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  peakRssMb: number;
  metrics?: BenchMetrics;
} {
  // 1 warmup process (discarded)
  const warm = child(file, ["--case", id, "--path", path, "--single-sample"]);
  if (typeof warm.error === "string") throw new Error(warm.error);
  const durations: number[] = [];
  const metricSamples: (BenchMetrics | undefined)[] = [];
  let peakRssMb = 0;
  for (let i = 0; i < samples; i++) {
    const res = child(file, ["--case", id, "--path", path, "--single-sample"]);
    if (typeof res.error === "string") throw new Error(res.error);
    durations.push(Number(res.durationMs));
    peakRssMb = Math.max(peakRssMb, Number(res.peakRssMb));
    if (res.metrics && typeof res.metrics === "object") {
      metricSamples.push(res.metrics as BenchMetrics);
    }
  }
  const summary = summarizeMetrics(metricSamples);
  return {
    samples,
    medianMs: median(durations),
    minMs: Math.min(...durations),
    maxMs: Math.max(...durations),
    peakRssMb,
    ...(summary ? { metrics: summary } : {}),
  };
}

try {
  for (const file of benchFiles(root)) {
    if (values.filter !== undefined && !file.includes(values.filter)) continue;
    const name = relative(join(root, "benchmarks"), file);
    const path = join(fixtures, name.replaceAll("/", "-"));
    process.stderr.write(`seeding ${name}\n`);
    child(file, ["--seed", "--path", path]);
    const listed = child(file, ["--list"]);
    const cases = (listed.cases ?? []) as Array<{
      id: string;
      measures: string;
      samples?: number;
      isolate?: boolean;
    }>;
    for (const item of cases) {
      const sampleCount = Number(values.samples ?? item.samples ?? 5);
      const result = item.isolate
        ? runIsolated(file, item.id, path, sampleCount)
        : (() => {
            const args = ["--case", item.id, "--path", path];
            if (values.samples !== undefined) args.push("--samples", values.samples);
            const raw = child(file, args);
            if (typeof raw.error === "string") throw new Error(raw.error);
            return {
              samples: Number(raw.samples),
              medianMs: Number(raw.medianMs),
              minMs: Number(raw.minMs),
              maxMs: Number(raw.maxMs),
              peakRssMb: Number(raw.peakRssMb),
              ...(raw.metrics && typeof raw.metrics === "object"
                ? { metrics: raw.metrics as BenchMetrics }
                : {}),
            };
          })();
      rows.push({
        file: name,
        id: item.id,
        measures: item.measures,
        ...result,
      });
      const row = rows.at(-1)!;
      process.stderr.write(
        `${name}: ${item.id} ${row.medianMs.toFixed(1)} ms (${row.minMs.toFixed(1)}–${row.maxMs.toFixed(1)} ms, n=${String(row.samples)})${row.metrics ? ` [${formatMetrics(row.metrics)}]` : ""}\n`,
      );
    }
  }
} finally {
  rmSync(fixtures, { recursive: true, force: true });
}

if (rows.length === 0) {
  process.stderr.write("no benchmark case matched\n");
  process.exitCode = 1;
} else {
  process.stdout.write(
    [
      "| case | what the user waits for | median ms | min–max ms | peak RSS MB | metrics |",
      "| --- | --- | ---: | ---: | ---: | --- |",
      ...rows.map(
        (row) =>
          `| \`${row.file}#${row.id}\` | ${row.measures} | ${row.medianMs.toFixed(1)} | ${row.minMs.toFixed(1)}–${row.maxMs.toFixed(1)} | ${row.peakRssMb.toFixed(0)} | ${formatMetrics(row.metrics)} |`,
      ),
      "",
    ].join("\n"),
  );
  process.stderr.write(`report: ${relative(root, writeReport(rows, values.json))}\n`);
}
