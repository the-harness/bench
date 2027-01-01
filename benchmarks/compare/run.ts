import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { codexAdapter } from "./adapters/codex.ts";
import { deepseekHarnessAdapter } from "./adapters/deepseek-harness.ts";
import { etaAdapter } from "./adapters/eta.ts";
import { harnessAdapter } from "./adapters/harness.ts";
import { kimiCodeAdapter } from "./adapters/kimi-code.ts";
import { minimaxCodeAdapter } from "./adapters/minimax-code.ts";
import { ohMyPiAdapter } from "./adapters/oh-my-pi.ts";
import { opencodeAdapter } from "./adapters/opencode.ts";
import { piAdapter } from "./adapters/pi.ts";
import { t3codeAdapter } from "./adapters/t3code.ts";
import { zcodeAdapter } from "./adapters/zcode.ts";
import { renderCompareChartPng, renderScenarioChartPng } from "./chart.ts";
import { formatCompareReport } from "./format.ts";
import { METHODOLOGY_VERSION } from "./types.ts";
import { HISTORY_METHODOLOGY_VERSION } from "../history-page/navigation.ts";
import type {
  CompareAdapterSpec,
  CompareCaseMeasurement,
  CompareCaseFailure,
  CompareCaseResult,
  CompareHostInfo,
  CompareImplementationResult,
  CompareReport,
  CompareScenario,
} from "./types.ts";
import { WEB_STREAM_METHODOLOGY_VERSION } from "../web-stream-render/workload.ts";
import { harnessWebConfig } from "../web-stream-render/web-stream-render.bench.ts";
import { runWebStreamBench } from "./web/runner.ts";
import { WEB_STREAM_ADAPTERS } from "./web/adapters.ts";
import { validateCaseResults } from "./support/runner.ts";
import { OH_MY_PI_WEB_ADAPTER } from "./web/oh-my-pi.ts";

const ADAPTERS: readonly CompareAdapterSpec[] = [
  harnessAdapter,
  deepseekHarnessAdapter,
  piAdapter,
  ohMyPiAdapter,
  minimaxCodeAdapter,
  zcodeAdapter,
  t3codeAdapter,
  kimiCodeAdapter,
  opencodeAdapter,
  etaAdapter,
  codexAdapter,
];

const WEB_ADAPTERS: readonly CompareAdapterSpec[] = [
  {
    ...harnessAdapter,
    name: "harness (ChatTranscript)",
    run: ({ samplesOverride }) => runWebStreamBench(harnessWebConfig(), { samplesOverride }),
    runtime: "Chromium + production component replay (Vue 3)",
    storage: "none (component replay)",
    note: "Worker peak RSS includes build tooling and excludes Chromium.",
  },
  ...WEB_STREAM_ADAPTERS,
  OH_MY_PI_WEB_ADAPTER,
];

function commandOutput(command: string, args: readonly string[], cwd: string): string | undefined {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function buildExecEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const http = env.HTTP_PROXY || env.http_proxy;
  const https = env.HTTPS_PROXY || env.https_proxy || http;
  if (http || https) {
    env.NODE_USE_ENV_PROXY = "1";
    if (http) {
      env.HTTP_PROXY = http;
      env.http_proxy = http;
    }
    if (https) {
      env.HTTPS_PROXY = https;
      env.https_proxy = https;
    }
  }
  return env;
}

const execEnv = buildExecEnv();

function execPrepare(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...execEnv, ...options.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? 600_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim().slice(-2000);
    throw new Error(`${command} ${args.join(" ")} failed (${String(result.status)}):\n${tail}`);
  }
  return result.stdout;
}

function collectHostInfo(root: string): CompareHostInfo {
  const cpuList = cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    cpus: cpuList.length,
    cpuModel: cpuList[0]?.model ?? "unknown",
    memoryGb: totalmem() / 1024 / 1024 / 1024,
    nodeVersion: process.version,
    bunVersion: commandOutput("bun", ["--version"], root),
    rustVersion: commandOutput("rustc", ["--version"], root),
  };
}

function resolveRefCommit(root: string, submodulePath?: string): string | undefined {
  if (!submodulePath || !existsSync(join(root, submodulePath, ".git"))) return undefined;
  return commandOutput("git", ["-C", join(root, submodulePath), "rev-parse", "HEAD"], root);
}

const { values } = parseArgs({
  options: {
    prepare: { type: "boolean" },
    "prepare-only": { type: "boolean" },
    scenario: { type: "string" },
    impl: { type: "string" },
    samples: { type: "string" },
    json: { type: "string" },
    markdown: { type: "string" },
    chart: { type: "string" },
    "chart-url": { type: "string" },
    previous: { type: "string" },
  },
});

const scenario = (values.scenario ?? "session-open") as CompareScenario;
if (!["session-open", "history-page", "agent-step", "multi-session", "web-stream-render"].includes(scenario)) {
  throw new Error(`Unknown --scenario=${String(values.scenario)}`);
}

const root = process.cwd();
const filterIds = values.impl
  ? new Set(
      values.impl
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    )
  : undefined;
const scenarioAdapters = scenario === "web-stream-render" ? WEB_ADAPTERS : ADAPTERS;
const unknownIds = [...(filterIds ?? [])].filter((id) => !scenarioAdapters.some((adapter) => adapter.id === id));
if (unknownIds.length) throw new Error(`Unknown implementation for ${scenario}: ${unknownIds.join(", ")}`);
const selected = scenarioAdapters.filter((adapter) => !filterIds || filterIds.has(adapter.id));
if (selected.length === 0) {
  throw new Error(`No matching implementation for --impl=${String(values.impl)}`);
}

const samplesOverride = values.samples !== undefined ? Number(values.samples) : undefined;
if (samplesOverride !== undefined && (!Number.isSafeInteger(samplesOverride) || samplesOverride < 1)) {
  throw new Error("--samples must be a positive integer");
}


async function ensurePrepared(
  adapter: CompareAdapterSpec,
  refCommit: string | undefined,
): Promise<void> {
  if (!adapter.prepare) return;
  const sentinelPath = join(
    root,
    "node_modules",
    ".cache",
    "bench-prepared",
    `${scenario === "web-stream-render" ? "web-" : ""}${adapter.id}.json`,
  );
  const preparationKey = createHash("sha256")
    .update(refCommit ?? "")
    .update(adapter.prepare.toString())
    .digest("hex");
  const cacheEntry = `${JSON.stringify({ refCommit, preparationKey })}\n`;
  const alreadyPrepared =
    refCommit !== undefined &&
    existsSync(sentinelPath) &&
    readFileSync(sentinelPath, "utf8") === cacheEntry &&
    (adapter.isPrepared ? adapter.isPrepared({ root, env: execEnv }) : true);
  if (alreadyPrepared) return;
  process.stderr.write(`preparing ${adapter.id}...\n`);
  await adapter.prepare({
    root,
    env: execEnv,
    exec: execPrepare,
  });
  if (refCommit !== undefined) {
    mkdirSync(dirname(sentinelPath), { recursive: true });
    writeFileSync(sentinelPath, cacheEntry);
  }
}

if (values["prepare-only"]) {
  let hasError = false;
  for (const adapter of selected) {
    process.stderr.write(`==> prepare ${adapter.id}\n`);
    const refCommit = resolveRefCommit(root, adapter.submodulePath);
    if (adapter.submodulePath && !refCommit) {
      process.stderr.write(`SKIPPED ${adapter.id}: Submodule ${adapter.submodulePath} is not initialized\n`);
      hasError = true;
      continue;
    }
    try {
      await ensurePrepared(adapter, refCommit);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`FAILED prepare ${adapter.id}: ${message}\n`);
      hasError = true;
    }
  }
  if (hasError) process.exit(1);
  process.exit(0);
}

const fixtures = mkdtempSync(join(tmpdir(), "harness-bench-compare-"));
const results: CompareImplementationResult[] = [];

try {
  for (const adapter of selected) {
    process.stderr.write(`==> ${adapter.id}\n`);
    const refCommit = resolveRefCommit(root, adapter.submodulePath);
    const implementation = {
      id: adapter.id,
      name: adapter.name,
      runtime: adapter.runtime,
      storage: typeof adapter.storage === "function" ? adapter.storage(scenario) : adapter.storage,
      note: adapter.note,
      refCommit,
    };
    if (adapter.submodulePath && !refCommit) {
      results.push({
        ...implementation,
        status: "skipped",
        error: `Submodule ${adapter.submodulePath} is not initialized`,
        cases: [],
      });
      continue;
    }
    const workDir = join(fixtures, adapter.id);
    mkdirSync(workDir, { recursive: true });
    try {
      if (values.prepare) {
        await ensurePrepared(adapter, refCommit);
      }
      const outcomes = await adapter.run({
        root,
        workDir,
        scenario,
        samplesOverride,
        env: { ...execEnv, BENCH_SCENARIO: scenario },
      });
      validateCaseResults(outcomes, { implementationId: adapter.id, scenario, samplesOverride });
      const cases = outcomes.filter((item): item is CompareCaseMeasurement => !("sampleFailures" in item));
      const caseFailures = outcomes.filter((item): item is CompareCaseFailure => "sampleFailures" in item);
      results.push({ ...implementation, status: caseFailures.length ? "partial" : "ok", cases,
        ...(caseFailures.length ? { caseFailures } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`FAILED ${adapter.id}: ${message}\n`);
      results.push({ ...implementation, status: "error", error: message, cases: [] });
    }
  }
} finally {
  rmSync(fixtures, { recursive: true, force: true });
}

const report: CompareReport = {
  scenario,
  methodologyVersion: scenario === "session-open" ? METHODOLOGY_VERSION
    : scenario === "agent-step" ? 3 : scenario === "history-page" ? HISTORY_METHODOLOGY_VERSION
      : scenario === "web-stream-render" ? WEB_STREAM_METHODOLOGY_VERSION : 4,
  createdAt: new Date().toISOString(),
  commitSha: commandOutput("git", ["rev-parse", "HEAD"], root) ?? "unknown",
  host: collectHostInfo(root),
  results,
};

const previous = values.previous
  ? (JSON.parse(readFileSync(values.previous, "utf8")) as CompareReport)
  : undefined;

const stamp = report.createdAt.replaceAll(":", "-");
const jsonPath = values.json ?? join(root, "temp", "artifacts", "bench", `compare-${stamp}.json`);
mkdirSync(dirname(jsonPath), { recursive: true });
writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);

if (values.chart) {
  if (scenario === "session-open") {
    await renderCompareChartPng(report, values.chart);
  } else {
    await renderScenarioChartPng(scenario, report, values.chart);
  }
}

const markdown = formatCompareReport(report, {
  previous,
  chartUrl: values["chart-url"],
});
if (values.markdown) {
  mkdirSync(dirname(values.markdown), { recursive: true });
  writeFileSync(values.markdown, markdown);
}

process.stdout.write(markdown);
process.stderr.write(`compare report: ${relative(root, jsonPath)}\n`);

if (results.some((result) => result.status !== "ok" && result.status !== "partial")) process.exitCode = 1;
