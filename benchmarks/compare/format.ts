import {
  METHODOLOGY_VERSION,
  type CompareImplementationResult,
  type CompareReport,
  type CompareScenario,
} from "./types.ts";

const titles: Record<CompareScenario, string> = {
  "session-open": "会话恢复",
  "history-page": "浏览历史",
  "agent-step": "工具调用到下一次模型请求",
  "multi-session": "多会话执行",
  "web-stream-render": "Web 聊天回复可见性",
};

function inline(text: string): string {
  return text.split("\n")[0]!.replaceAll("|", "\\|").replaceAll("`", "'");
}

function formatMs(ms: number): string {
  return ms.toFixed(ms < 10 ? 2 : ms < 100 ? 1 : 0);
}

function formatDelta(current: number, previous: number): string {
  const pct = ((current - previous) / previous) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function matchingPrevious(report: CompareReport, previous?: CompareReport): CompareReport | undefined {
  if (
    previous?.methodologyVersion === METHODOLOGY_VERSION &&
    report.methodologyVersion === previous.methodologyVersion &&
    report.scenario === previous.scenario &&
    report.host.platform === previous.host.platform &&
    report.host.arch === previous.host.arch &&
    report.host.cpuModel === previous.host.cpuModel &&
    report.host.nodeVersion === previous.host.nodeVersion
  ) {
    return previous;
  }
}

function snapshot(report: CompareReport): string {
  const time = new Date(report.createdAt).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
  return `\`${report.commitSha.slice(0, 8)}\` · ${time} CST · ${report.host.platform}/${report.host.arch} · ${report.host.cpuModel} · Node ${report.host.nodeVersion} · 口径 v${report.methodologyVersion}`;
}

function formatScenarioSection(
  current: CompareReport,
  mainReport: CompareReport,
  previousReport?: CompareReport,
  heading?: string,
): string[] {
  const lines: string[] = [];
  if (heading) lines.push(heading, "");
  if (current.commitSha !== mainReport.commitSha) lines.push(snapshot(current), "");
  for (const result of current.results) {
    if (result.status === "ok" || result.status === "partial") continue;
    lines.push(`- **${result.id}** (${result.status}) — ${inline(result.error ?? "unknown")}`);
  }
  const previous = matchingPrevious(current, previousReport);
  const reportRss = current.scenario !== "web-stream-render";
  lines.push(
    `| 实现 | 场景 | 测量范围 | 中位数 (最小–最大, n)${reportRss ? " | 采样进程峰值 RSS (MiB)" : ""} | 样本指标${previous ? " | 较上次" : ""} |`,
    `| --- | --- | --- | ---:${reportRss ? " | ---:" : ""} | ---${previous ? " | ---:" : ""} |`,
  );
  for (const result of current.results) {
    const prior = previous?.results.find((item) =>
      item.id === result.id && item.status === "ok" &&
      item.refCommit === result.refCommit && item.runtime === result.runtime,
    );
    for (const item of result.cases) {
      if (result.caseFailures?.some(failure => failure.scale === item.scale)) continue;
      const prev = prior?.cases.find((value) => value.scale === item.scale && value.samples === item.samples);
      const delta = previous ? ` | ${prev ? formatDelta(item.medianMs, prev.medianMs) : "—"}` : "";
      const metrics = Object.entries(item.metrics ?? {})
        .filter(([key]) => key !== "durationMs")
        .map(([key, value]) => `${inline(key)}=${Number.isInteger(value) ? value : value.toFixed(2)}`)
        .join(", ");
      lines.push(
        `| ${result.id} | \`${item.scale}\` | ${inline(item.measures)} | ${formatMs(item.medianMs)} (${formatMs(item.minMs)}–${formatMs(item.maxMs)}, ${item.samples}) ms${reportRss ? ` | ${item.peakRssMb.toFixed(0)}` : ""} | ${metrics || "—"}${delta} |`,
      );
    }
    for (const failure of result.caseFailures ?? []) {
      const failedSamples = failure.sampleFailures.map(sample =>
        `${sample.sample === "warmup" ? "预热" : `样本 ${sample.sample}`}：${sample.reason}（${sample.sessionIds.map(inline).join(", ")}）`,
      ).join("；");
      const successfulSamples = failure.successfulSamplesMs.length
        ? `；成功样本 ms：${failure.successfulSamplesMs.join(", ")}` : "";
      lines.push(
        `| ${result.id} | \`${failure.scale}\` | ${inline(failure.measures)} | 失败（${failure.successfulSamplesMs.length}/${failure.samples} 成功）${reportRss ? " | —" : ""} | ${failedSamples}${successfulSamples}${previous ? " | —" : ""} |`,
      );
    }
  }
  return lines;
}

export function formatCompareReport(
  report: CompareReport,
  options: {
    readonly previous?: CompareReport;
    readonly otherScenarios?: readonly CompareReport[];
    readonly marker?: string;
    readonly chartUrl?: string;
    readonly trendChartUrl?: string;
    readonly rawDataUrl?: string;
    readonly historyUrl?: string;
    readonly runUrl?: string;
  } = {},
): string {
  const suite = [report, ...(options.otherScenarios ?? [])];
  const lines: string[] = [];
  if (options.marker) lines.push(options.marker, "");
  lines.push(
    `# ${suite.length > 1 ? "跨实现性能总报告" : titles[report.scenario]}`,
    "",
    snapshot(report),
    "",
  );
  if (options.chartUrl) {
    lines.push(`<img src="${options.chartUrl}" width="860" alt="${suite.length > 1 ? "跨实现性能总览" : titles[report.scenario]}" />`, "");
  }
  if (options.trendChartUrl) {
    lines.push(`<img src="${options.trendChartUrl}" width="860" alt="Harness 历史趋势" />`, "");
  }
  const dataLinks = [
    options.rawDataUrl ? `[全部场景原始 JSON](${options.rawDataUrl})` : undefined,
    options.historyUrl ? `[history.json](${options.historyUrl})` : undefined,
    options.runUrl ? `[运行日志和附件](${options.runUrl})` : undefined,
  ].filter(Boolean);
  if (dataLinks.length > 0) lines.push(dataLinks.join(" · "), "");

  const hasWebWatch = suite.some(current => current.scenario === "web-stream-render" && current.methodologyVersion >= 5);
  const collapse = suite.length > 1 || Boolean(options.chartUrl) || hasWebWatch;
  if (collapse) lines.push("<details>", "<summary>原始采样数据</summary>", "");
  for (const current of suite) {
    const version = current.methodologyVersion === report.methodologyVersion ? "" : `（口径 v${current.methodologyVersion}）`;
    const heading = suite.length > 1 ? `### ${titles[current.scenario]}${version}` : undefined;
    lines.push(...formatScenarioSection(current, report, options.previous, heading), "");
  }
  if (collapse) lines.push("</details>", "");

  return `${lines.join("\n")}\n`;
}
