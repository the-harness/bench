import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repository = process.env.GITHUB_REPOSITORY?.trim();
const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
if (!repository) throw new Error("GITHUB_REPOSITORY is required");
if (!token) throw new Error("GITHUB_TOKEN is required");

const root = process.cwd();
const refName = process.env.BENCH_REF?.trim() || "main";
const marker = "<!-- harness-daily-bench-report -->";
const issueTitle = "Benchmark: Daily Cross-Implementation Performance Summary";
const id = new Date().toISOString().replace(/[:.]/g, "-");
const logs = process.env.BENCH_OUTPUT_DIR || resolve(process.env.RUNNER_TEMP || tmpdir(), "daily-bench", id);
mkdirSync(logs, { recursive: true });

const env = {
  ...process.env,
  GH_TOKEN: token,
  GIT_TERMINAL_PROMPT: "0",
  GH_PROMPT_DISABLED: "1",
};

function run(command, args, options = {}) {
  const { allowFailure = false, cwd = root, ...rest } = options;
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 3_600_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    ...rest,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${String(result.status ?? result.error?.code)}):\n${result.stderr || result.stdout}`,
    );
  }
  return result;
}

const git = (...args) => run("git", ["-c", "core.hooksPath=/dev/null", ...args]).stdout.trim();
const gh = (...args) => run("gh", [...args, "--repo", repository]).stdout.trim();

function fetchAssetsFiles(previousPath) {
  const remoteUrl = `https://x-access-token:${token}@github.com/${repository}.git`;
  const fetched = run(
    "git",
    ["-c", "core.hooksPath=/dev/null", "fetch", "--depth", "1", remoteUrl, "refs/heads/bench-assets"],
    { allowFailure: true },
  );
  if (fetched.status !== 0) return { history: [], hasPrevious: false };

  let history = [];
  const rawHistory = run("git", ["show", "FETCH_HEAD:history.json"], { allowFailure: true });
  if (rawHistory.status === 0) {
    try {
      const parsed = JSON.parse(rawHistory.stdout);
      if (Array.isArray(parsed?.entries)) history = parsed.entries;
    } catch {}
  }

  let hasPrevious = false;
  const rawPrev = run("git", ["show", "FETCH_HEAD:compare.json"], { allowFailure: true });
  if (rawPrev.status === 0 && rawPrev.stdout.trim()) {
    try {
      const parsed = JSON.parse(rawPrev.stdout);
      const previous = parsed.reports?.find((report) => report.scenario === "session-open") ?? parsed;
      writeFileSync(previousPath, JSON.stringify(previous));
      hasPrevious = true;
    } catch {}
  }
  return { history, hasPrevious };
}

function publishBenchAssets({ chartPath, trendPath, jsonPath, historyFilePath, shortSha }) {
  const assetDir = join(logs, "bench-assets");
  rmSync(assetDir, { recursive: true, force: true });
  mkdirSync(assetDir, { recursive: true });
  const stamp = id.replace(/[^0-9A-Za-z]/g, "").slice(0, 15);
  const files = [];

  let chartUrl;
  if (chartPath && existsSync(chartPath)) {
    const name = `session-open-${shortSha}-${stamp}.png`;
    copyFileSync(chartPath, join(assetDir, name));
    files.push(name);
    chartUrl = `https://github.com/${repository}/blob/bench-assets/${name}?raw=true`;
  }

  let trendChartUrl;
  if (trendPath && existsSync(trendPath)) {
    const name = `trend-${shortSha}-${stamp}.png`;
    copyFileSync(trendPath, join(assetDir, name));
    files.push(name);
    trendChartUrl = `https://github.com/${repository}/blob/bench-assets/${name}?raw=true`;
  }

  let rawDataUrl;
  if (jsonPath && existsSync(jsonPath)) {
    copyFileSync(jsonPath, join(assetDir, "compare.json"));
    files.push("compare.json");
    rawDataUrl = `https://github.com/${repository}/blob/bench-assets/compare.json`;
  }

  let historyUrl;
  if (historyFilePath && existsSync(historyFilePath)) {
    copyFileSync(historyFilePath, join(assetDir, "history.json"));
    files.push("history.json");
    historyUrl = `https://github.com/${repository}/blob/bench-assets/history.json`;
  }

  const runAssetGit = (...args) =>
    run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: assetDir }).stdout.trim();
  runAssetGit("init");
  runAssetGit("checkout", "--orphan", "bench-assets");
  runAssetGit("config", "user.name", "github-actions[bot]");
  runAssetGit("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  runAssetGit("add", ...files);
  runAssetGit("commit", "-m", `chore(bench): update report assets for ${shortSha}`);
  runAssetGit(
    "push",
    "--force",
    `https://x-access-token:${token}@github.com/${repository}.git`,
    "HEAD:refs/heads/bench-assets",
  );
  rmSync(assetDir, { recursive: true, force: true });
  return { chartUrl, trendChartUrl, rawDataUrl, historyUrl };
}

function findOrCreateIssue(bodyFile) {
  const listed = JSON.parse(
    gh(
      "issue",
      "list",
      "--state",
      "open",
      "--search",
      "harness-daily-bench-report in:body",
      "--limit",
      "20",
      "--json",
      "number,body",
    ),
  );
  const existing = listed.find(
    (item) => typeof item.body === "string" && item.body.includes(marker),
  );
  if (existing) {
    gh("issue", "edit", String(existing.number), "--title", issueTitle, "--body-file", bodyFile);
    return existing.number;
  }

  const createdUrl = gh(
    "issue",
    "create",
    "--title",
    issueTitle,
    "--body-file",
    bodyFile,
  );
  const match = createdUrl.match(/\/issues\/(\d+)\s*$/);
  if (!match) {
    throw new Error(`Could not parse created issue number from: ${createdUrl}`);
  }
  return Number(match[1]);
}

function ensurePinned(issueNumber) {
  const [owner, name] = repository.split("/");
  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) { id isPinned }
    }
  }`;
  const resp = JSON.parse(
    run("gh", [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `number=${String(issueNumber)}`,
    ]).stdout,
  );
  const issue = resp?.data?.repository?.issue;
  if (!issue) throw new Error(`Issue #${String(issueNumber)} not found via GraphQL`);
  if (issue.isPinned) return;
  const mutation = `mutation($issueId: ID!) {
    pinIssue(input: { issueId: $issueId }) {
      issue { isPinned }
    }
  }`;
  const pin = run(
    "gh",
    ["api", "graphql", "-f", `query=${mutation}`, "-F", `issueId=${issue.id}`],
    { allowFailure: true },
  );
  if (pin.status !== 0) {
    console.warn(`Warning: failed to pin issue #${String(issueNumber)}: ${pin.stderr}`);
  }
}

const { values: cliArgs } = parseArgs({
  options: {
    "merge-dir": { type: "string" },
  },
  strict: false,
});

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function collectJsonFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) collectJsonFiles(fullPath, out);
    else if (entry.isFile() && entry.name.endsWith(".json")) out.push(fullPath);
  }
  return out;
}

function mergeMetricRecords(records) {
  const keys = new Set(records.flatMap((record) => Object.keys(record)));
  if (keys.size === 0) return undefined;
  const merged = {};
  for (const key of keys) {
    const vals = records.map((record) => record[key]).filter((v) => typeof v === "number" && Number.isFinite(v));
    if (vals.length > 0) merged[key] = median(vals);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeCaseMeasurements(items, summarizeMetrics) {
  const first = items[0];
  const samples = items.reduce((sum, item) => sum + item.samples, 0);
  const allSamplesMs = items.flatMap((item) => (Array.isArray(item.samplesMs) ? item.samplesMs : []));
  const hasAllSamplesMs = allSamplesMs.length === samples && allSamplesMs.length > 0;
  const medianMs = hasAllSamplesMs ? median(allSamplesMs) : median(items.map((item) => item.medianMs));
  const minMs = Math.min(...items.map((item) => item.minMs));
  const maxMs = Math.max(...items.map((item) => item.maxMs));
  const peakRssMb = Math.max(...items.map((item) => item.peakRssMb));
  const rssDeltas = items.map((item) => item.rssDeltaMb).filter((v) => typeof v === "number" && Number.isFinite(v));
  const storageValues = items.map((item) => item.storageBytes).filter((v) => typeof v === "number" && Number.isFinite(v));
  const allMetricSamples = items.flatMap((item) => (Array.isArray(item.metricSamples) ? item.metricSamples : []));
  const metrics = allMetricSamples.length > 0
    ? summarizeMetrics(allMetricSamples)
    : mergeMetricRecords(items.map((item) => item.metrics).filter(Boolean));

  return {
    scale: first.scale,
    id: first.id,
    measures: first.measures,
    samples,
    ...(hasAllSamplesMs ? { samplesMs: allSamplesMs } : {}),
    medianMs,
    minMs,
    maxMs,
    peakRssMb,
    ...(rssDeltas.length > 0 ? { rssDeltaMb: median(rssDeltas) } : {}),
    ...(storageValues.length > 0 ? { storageBytes: Math.max(...storageValues) } : {}),
    ...(metrics ? { metrics } : {}),
    ...(allMetricSamples.length > 0 ? { metricSamples: allMetricSamples } : {}),
  };
}

function mergeScenarioReports(shards, summarizeMetrics) {
  const base = shards[0];
  const implOrder = [];
  const implMap = new Map();

  for (const shard of shards) {
    for (const impl of shard.results ?? []) {
      if (!implMap.has(impl.id)) {
        implOrder.push(impl.id);
        implMap.set(impl.id, []);
      }
      implMap.get(impl.id).push(impl);
    }
  }

  const results = implOrder.map((implId) => {
    const implShards = implMap.get(implId);
    const first = implShards[0];
    const caseGroups = new Map();
    const caseOrder = [];
    for (const impl of implShards) {
      for (const item of impl.cases ?? []) {
        if (!caseGroups.has(item.scale)) {
          caseOrder.push(item.scale);
          caseGroups.set(item.scale, []);
        }
        caseGroups.get(item.scale).push(item);
      }
    }
    const cases = caseOrder.map((scale) => mergeCaseMeasurements(caseGroups.get(scale), summarizeMetrics));

    const failureGroups = new Map();
    for (const impl of implShards) {
      for (const failure of impl.caseFailures ?? []) {
        if (!failureGroups.has(failure.scale)) failureGroups.set(failure.scale, []);
        failureGroups.get(failure.scale).push(failure);
      }
    }
    const caseFailures = [...failureGroups.values()].map((group) => {
      let offset = 0;
      const sampleFailures = [];
      const successfulSamplesMs = [];
      let samples = 0;
      for (const item of group) {
        successfulSamplesMs.push(...(item.successfulSamplesMs ?? []));
        for (const sf of item.sampleFailures ?? []) {
          sampleFailures.push({
            ...sf,
            sample: typeof sf.sample === "number" ? sf.sample + offset : sf.sample,
          });
        }
        offset += item.samples ?? 0;
        samples += item.samples ?? 0;
      }
      return {
        scale: group[0].scale,
        id: group[0].id,
        measures: group[0].measures,
        samples,
        successfulSamplesMs,
        sampleFailures,
      };
    });

    const statuses = implShards.map((item) => item.status);
    let status = "ok";
    if (statuses.some((s) => s === "error")) status = "error";
    else if (statuses.some((s) => s === "skipped")) status = "skipped";
    else if (statuses.some((s) => s === "partial") || caseFailures.length > 0) status = "partial";

    const error = implShards.find((item) => item.error)?.error;
    return {
      id: first.id,
      name: first.name,
      runtime: first.runtime,
      storage: first.storage,
      ...(first.note ? { note: first.note } : {}),
      ...(first.refCommit ? { refCommit: first.refCommit } : {}),
      status,
      ...(error ? { error } : {}),
      cases,
      ...(caseFailures.length > 0 ? { caseFailures } : {}),
    };
  });

  return {
    scenario: base.scenario,
    methodologyVersion: base.methodologyVersion,
    createdAt: shards.map((s) => s.createdAt).sort().at(-1) ?? base.createdAt,
    commitSha: base.commitSha,
    host: base.host,
    results,
  };
}

async function main() {
  const latest = git("rev-parse", "HEAD");
  const committedAt = git("show", "-s", "--format=%cI", latest);
  const previousReportPath = join(logs, "previous-compare.json");
  const historyPath = join(logs, "history.json");
  const { history: remoteHistory, hasPrevious } = fetchAssetsFiles(previousReportPath);

  const jsonOut = join(logs, "compare.json");
  const chartOut = join(logs, "chart.png");
  const trendOut = join(logs, "trend.png");
  const scenarios = ["session-open", "history-page", "agent-step", "multi-session", "web-stream-render"];
  const reports = [];
  const failures = [];
  let harnessStreamWrite;

  const { summarizeMetrics } = await import(
    pathToFileURL(join(root, "benchmarks", "support", "bench.ts")).href
  );

  const mergeDir = typeof cliArgs["merge-dir"] === "string" ? resolve(cliArgs["merge-dir"]) : undefined;
  if (mergeDir) {
    const jsonFiles = collectJsonFiles(mergeDir);
    const shardsByScenario = new Map(scenarios.map((s) => [s, []]));
    for (const file of jsonFiles) {
      const name = file.split("/").pop() ?? "";
      if (name === "harness-stream-write.json") {
        harnessStreamWrite = JSON.parse(readFileSync(file, "utf8"));
        continue;
      }
      if (!name.startsWith("compare-")) continue;
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed?.scenario && shardsByScenario.has(parsed.scenario)) {
        shardsByScenario.get(parsed.scenario).push(parsed);
      }
    }
    for (const scenario of scenarios) {
      const shards = shardsByScenario.get(scenario) ?? [];
      if (shards.length === 0) {
        failures.push(`${scenario}: no shard measurements found in ${mergeDir}`);
        continue;
      }
      try {
        for (const shard of shards) {
          if (shard.commitSha !== latest) {
            throw new Error(`shard commitSha ${shard.commitSha} does not match HEAD ${latest}`);
          }
        }
        const report = mergeScenarioReports(shards, summarizeMetrics);
        const incomplete = report.results.filter((result) => result.status !== "ok" && result.status !== "partial");
        for (const result of incomplete) {
          failures.push(`${scenario}/${result.id}: ${result.error?.split("\n")[0] ?? result.status}`);
        }
        if (incomplete.length === 0 && report.results.length === 0) {
          failures.push(`${scenario}: missing complete measurements`);
        }
        reports.push(report);
      } catch (error) {
        failures.push(`${scenario}: ${error.message}`);
      }
    }
    if (!harnessStreamWrite) {
      failures.push("stream-write/harness: missing harness-stream-write.json");
    }
  } else {
    for (const scenario of scenarios) {
      const out = join(logs, `compare-${scenario}.json`);
      const args = ["benchmarks/compare/run.ts", "--scenario", scenario, "--json", out];
      if (scenario === "session-open" && hasPrevious) {
        args.push("--previous", previousReportPath);
      }
      const res = run("node", args, { stdio: "inherit", allowFailure: true });
      try {
        const report = JSON.parse(readFileSync(out, "utf8"));
        if (report.scenario !== scenario || report.commitSha !== latest) {
          throw new Error("scenario or checkout does not match the requested run");
        }
        const incomplete = report.results.filter((result) => result.status !== "ok" && result.status !== "partial");
        for (const result of incomplete) {
          failures.push(`${scenario}/${result.id}: ${result.error?.split("\n")[0] ?? result.status}`);
        }
        if (incomplete.length === 0 && (res.status !== 0 || report.results.length === 0)) {
          failures.push(`${scenario}: missing complete measurements (process exit ${res.status ?? res.error?.code})`);
        }
        reports.push(report);
      } catch (error) {
        failures.push(`${scenario}: ${error.message}`);
      }
    }

    const streamWriteOut = join(logs, "harness-stream-write.json");
    const streamWrite = run("node", ["benchmarks/run.ts", "--filter", "stream-write", "--json", streamWriteOut], {
      stdio: "inherit",
      allowFailure: true,
    });
    if (streamWrite.status !== 0) {
      failures.push(`stream-write/harness: process exited with ${streamWrite.status ?? streamWrite.error?.code}`);
    }
    harnessStreamWrite = existsSync(streamWriteOut)
      ? JSON.parse(readFileSync(streamWriteOut, "utf8"))
      : undefined;
  }

  const [sessionOpen, historyPage, agentStep, multiSession, webStreamRender] = reports;
  writeFileSync(jsonOut, `${JSON.stringify({ reports, harnessStreamWrite, failures }, null, 2)}\n`);
  const blockingFailures = failures.filter(
    (msg) =>
      msg.includes("/harness:") ||
      msg.startsWith("stream-write/") ||
      scenarios.some((s) => msg.startsWith(`${s}: `)),
  );
  if (blockingFailures.length > 0) {
    throw new Error(`Bench run incomplete:\n${blockingFailures.join("\n")}`);
  }
  if (failures.length > 0) {
    console.warn(`Non-blocking external implementation failures:\n${failures.join("\n")}`);
  }

  const { METHODOLOGY_VERSION } = await import(
    pathToFileURL(join(root, "benchmarks", "compare", "types.ts")).href
  );
  const { extractHarnessHistoryEntry, upsertHistoryEntry, writeHistoryFile } = await import(
    pathToFileURL(join(root, "benchmarks", "compare", "history.ts")).href
  );
  const { renderMasterOverviewPng, renderTrendChartPng } = await import(
    pathToFileURL(join(root, "benchmarks", "compare", "chart.ts")).href
  );
  const { formatCompareReport } = await import(
    pathToFileURL(join(root, "benchmarks", "compare", "format.ts")).href
  );

  await renderMasterOverviewPng(
    { sessionOpen, historyPage, agentStep, multiSession, webStreamRender },
    chartOut,
  );

  let history = [];
  for (const remoteEntry of remoteHistory) {
    if (remoteEntry.methodologyVersion === METHODOLOGY_VERSION) {
      history = upsertHistoryEntry(history, remoteEntry);
    }
  }
  if (refName === "main") {
    const entry = extractHarnessHistoryEntry(sessionOpen, committedAt);
    if (entry) history = upsertHistoryEntry(history, entry);
  }
  if (history.length > 0) {
    writeHistoryFile(historyPath, history);
    await renderTrendChartPng(history, trendOut);
  }

  const { chartUrl, trendChartUrl, rawDataUrl, historyUrl } = publishBenchAssets({
    chartPath: chartOut,
    trendPath: existsSync(trendOut) ? trendOut : undefined,
    jsonPath: jsonOut,
    historyFilePath: history.length > 0 ? historyPath : undefined,
    shortSha: latest.slice(0, 8),
  });

  const previous = hasPrevious ? JSON.parse(readFileSync(previousReportPath, "utf8")) : undefined;
  const body = formatCompareReport(sessionOpen, {
    otherScenarios: reports.slice(1),
    runUrl: process.env.GITHUB_RUN_ID ? `https://github.com/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined,
    previous,
    marker,
    chartUrl,
    trendChartUrl,
    rawDataUrl,
    historyUrl,
  });
  const bodyFile = join(logs, "issue-body.md");
  writeFileSync(bodyFile, body);

  const issueNumber = findOrCreateIssue(bodyFile);
  ensurePinned(issueNumber);
  console.log(`Updated pinned bench issue #${String(issueNumber)} for ${latest.slice(0, 8)}`);
}

await main();
