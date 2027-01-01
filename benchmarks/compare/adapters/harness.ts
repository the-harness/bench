import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { HISTORY_NAVIGATION_CASES } from "../../history-page/navigation.ts";
import { parseBenchPayload, pathSizeBytes } from "../support/adapter.ts";
import type {
  CompareAdapterSpec,
  CompareCaseMeasurement,
  CompareScale,
  CompareScenario,
} from "../types.ts";

const SCENARIO_CONFIG: Record<
  CompareScenario,
  {
    readonly file: string;
    readonly cases: Record<string, { readonly scale: CompareScale; readonly suffix?: string }>;
  }
> = {
  "session-open": {
    file: "benchmarks/session-open/session-open.bench.ts",
    cases: {
      "open-empty-session": { scale: "empty", suffix: "0" },
      "open-240-turn": { scale: "240", suffix: "240" },
      "open-5000-batch": { scale: "5000", suffix: "5000" },
      "read-240-turn": { scale: "240-read-all", suffix: "240" },
      "read-5000-batch": { scale: "5000-read-all", suffix: "5000" },
    },
  },
  "history-page": {
    file: "benchmarks/history-page/history-page.bench.ts",
    cases: Object.fromEntries(HISTORY_NAVIGATION_CASES.map(({ id, scale }) => [id, { scale }])),
  },
  "agent-step": {
    file: "benchmarks/agent-step/agent-step.bench.ts",
    cases: {
      "step-12-turn": { scale: "step-12-turn" },
      "step-120-turn": { scale: "step-120-turn" },
    },
  },
  "multi-session": {
    file: "benchmarks/multi-session/multi-session.bench.ts",
    cases: {
      "concurrent-1-session": { scale: "multi-1" },
      "concurrent-5-sessions": { scale: "multi-5" },
      "concurrent-32-sessions": { scale: "multi-32" },
      "concurrent-256-sessions": { scale: "multi-256" },
    },
  },
  "web-stream-render": {
    file: "benchmarks/web-stream-render/web-stream-render.bench.ts",
    cases: {
      "stream-reply-visible": { scale: "stream-reply-visible" },
    },
  },
};

function runHarnessChild(
  root: string,
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 300_000,
): Record<string, unknown> {
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    // Cap glibc arenas and Vite/oxc compiler threads so startup RSS stays stable on high-core CI hosts.
    MALLOC_ARENA_MAX: env.MALLOC_ARENA_MAX ?? "2",
    RAYON_NUM_THREADS: env.RAYON_NUM_THREADS ?? "2",
  };
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: root,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `harness bench exited ${String(result.status)}\n${result.stderr || result.stdout}`,
    );
  }
  const payload = parseBenchPayload(result.stdout);
  if (typeof payload.error === "string") throw new Error(payload.error);
  return payload;
}

export const harnessAdapter: CompareAdapterSpec = {
  id: "harness",
  name: "harness (this repo)",
  runtime: `Node ${process.version} (Vite SSR)`,
  storage: "SQLite (node:sqlite + LinkedTree)",
  note: "Loads the backend from source via Vite SSR.",
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const config = SCENARIO_CONFIG[scenario];
    const file = join(root, config.file);
    const fixturePath = join(workDir, "fixture");
    runHarnessChild(root, file, ["--seed", "--path", fixturePath], env);
    const listed = runHarnessChild(root, file, ["--list"], env);
    const cases = (listed.cases ?? []) as Array<{ id: string; measures: string }>;
    const measurements: CompareCaseMeasurement[] = [];
    for (const item of cases) {
      const mapping = config.cases[item.id];
      if (!mapping) continue;
      const args = ["--case", item.id, "--path", fixturePath];
      if (samplesOverride !== undefined) args.push("--samples", String(samplesOverride));
      const timeoutMs = mapping.scale === "multi-256" ? 2_400_000 : undefined;
      const measured = runHarnessChild(root, file, args, env, timeoutMs);
      const storageBytes = mapping.suffix
        ? pathSizeBytes(`${fixturePath}-${mapping.suffix}`)
        : undefined;
      measurements.push({
        scale: mapping.scale,
        id: item.id,
        measures: item.measures,
        samples: Number(measured.samples),
        medianMs: Number(measured.medianMs),
        minMs: Number(measured.minMs),
        maxMs: Number(measured.maxMs),
        peakRssMb: Number(measured.peakRssMb),
        ...(typeof measured.rssDeltaMb === "number" && Number.isFinite(measured.rssDeltaMb)
          ? { rssDeltaMb: measured.rssDeltaMb }
          : {}),
        ...(storageBytes !== undefined ? { storageBytes } : {}),
        ...(measured.metrics && typeof measured.metrics === "object"
          ? { metrics: measured.metrics as Record<string, number> }
          : {}),
        ...(Array.isArray(measured.metricSamples)
          ? { metricSamples: measured.metricSamples as Record<string, number>[] }
          : {}),
      });
    }
    return measurements;
  },
};
