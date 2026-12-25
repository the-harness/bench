import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "@playwright/test";
import { HISTORY_NAVIGATION_CASES } from "../history-page/navigation.ts";
import { MULTI_SESSION_STRESS_ARRIVAL_MS } from "./support/multi-session.mjs";
import type {
  CompareCaseFailure,
  CompareCaseMeasurement,
  CompareImplementationResult,
  CompareReport,
  CompareScale,
  CompareScenario,
  HarnessHistoryEntry,
} from "./types.ts";


function findCase(
  result: CompareImplementationResult | undefined,
  scale: CompareScale,
): CompareCaseMeasurement | undefined {
  if (result?.caseFailures?.some(item => item.scale === scale)) return undefined;
  return result?.cases.find((item) => item.scale === scale);
}

function caseFailureNotice(failure: CompareCaseFailure): string {
  const count = `${failure.successfulSamplesMs.length}/${failure.samples} 成功`;
  const warmup = failure.sampleFailures.some(sample => sample.sample === "warmup") ? " · 预热失败" : "";
  return `${failure.scale.replace("multi-", "")} 失败 · ${count}${warmup} · Bash 空输出`;
}

function caseFailureNotices(failures: readonly CompareCaseFailure[]): string {
  return failures.length === 1 ? caseFailureNotice(failures[0]!)
    : `${failures.length} 档失败 · Bash 空输出`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtMs(ms: number): string {
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  if (ms < 100) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(0)} ms`;
}

function fmtMb(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return mb < 1 ? `${(bytes / 1024).toFixed(0)} KB` : `${mb.toFixed(2)} MB`;
}

function sortOk(results: readonly CompareImplementationResult[]): CompareImplementationResult[] {
  return results
    .filter((r) => r.status === "ok")
    .sort((a, b) => {
      const a5k = findCase(a, "5000")?.medianMs ?? Number.POSITIVE_INFINITY;
      const b5k = findCase(b, "5000")?.medianMs ?? Number.POSITIVE_INFINITY;
      return a5k - b5k;
    });
}

function shortLabel(id: string): string {
  if (id === "deepseek-harness") return "dsh";
  return id;
}

function storageTag(res: CompareImplementationResult): string {
  if (res.id === "deepseek-harness") return "zstd";
  if (res.storage.includes("SQLite") && res.storage.includes("JSONL")) return "SQLite+JSONL";
  if (res.storage.includes("SQLite")) return "SQLite";
  return "JSONL";
}

function formatAsiaShanghai(iso: string): string {
  try {
    return `${new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso))} CST`;
  } catch {
    return iso;
  }
}

export function buildCompareChartHtml(report: CompareReport): string {
  const rows = sortOk(report.results);
  const width = 860;
  const pad = 12;
  const gap = 14;
  const fullW = width - pad * 2;
  const halfW = (fullW - gap) / 2;

  const headerH = 58;
  const fullRowH = 38;
  const halfRowH = 36;
  const fullPanelHeaderH = 54;
  const halfPanelHeaderH = 50;

  const p1H = fullPanelHeaderH + rows.length * fullRowH + 34;
  const p34H = halfPanelHeaderH + rows.length * halfRowH + 30;
  const totalH = headerH + p1H + gap + p34H + pad;

  const p1X = pad;
  const p1Y = headerH;
  const p3X = pad;
  const p3Y = p1Y + p1H + gap;
  const p4X = pad + halfW + gap;
  const p4Y = p3Y;

  const fullNameW = 148;
  const p1StatW = 315;
  const p1PlotX = p1X + fullNameW;
  const p1PlotW = fullW - fullNameW - p1StatW - 14;

  const MIN_MS = 0.04;
  const MAX_MS = Math.max(6000, ...rows.flatMap((result) => result.cases.map((item) => item.medianMs * 1.1)));
  const logMin = Math.log10(MIN_MS);
  const logMax = Math.log10(MAX_MS);
  const xOfMs = (ms: number): number => {
    const clamped = Math.min(MAX_MS, Math.max(MIN_MS, ms));
    return p1PlotX + ((Math.log10(clamped) - logMin) / (logMax - logMin)) * p1PlotW;
  };

  const halfNameW = 140;
  const p3StatW = 180;
  const p3PlotX = p3X + halfNameW;
  const p3PlotW = halfW - halfNameW - p3StatW - 10;
  const maxMb = Math.max(
    5,
    ...rows.map((r) => (findCase(r, "5000")?.storageBytes ?? 0) / 1024 / 1024),
  );
  const mbCeil = Math.ceil(maxMb / 5) * 5;

  const p4StatW = 120;
  const p4PlotX = p4X + halfNameW;
  const p4PlotW = halfW - halfNameW - p4StatW - 10;
  const maxRss = Math.max(200, ...rows.map((r) => findCase(r, "5000")?.peakRssMb ?? 0));
  const rssCeil = Math.ceil(maxRss / 200) * 200;

  const svg: string[] = [];
  const rect = (
    x: number,
    y: number,
    w: number,
    h: number,
    fill: string,
    extra = "",
  ) =>
    svg.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" fill="${fill}" ${extra}/>`,
    );
  const txt = (
    x: number,
    y: number,
    value: string,
    cls: string,
    anchor: "start" | "middle" | "end" = "start",
  ) =>
    svg.push(
      `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(value)}</text>`,
    );

  rect(0, 0, width, totalH, "#ffffff");
  const runtimes = [
    `Node ${report.host.nodeVersion}`,
    report.host.bunVersion ? `Bun ${report.host.bunVersion}` : "",
    report.host.rustVersion ? report.host.rustVersion.split(" ").slice(0, 2).join(" ") : "",
  ]
    .filter(Boolean)
    .join(" · ");

  txt(pad, 26, "Recent Transcript Ready (0 / 240 / 5,000 turns)", "title");
  txt(
    pad,
    46,
    `${report.commitSha.slice(0, 8)} · ${formatAsiaShanghai(report.createdAt)} · ${String(report.host.cpus)}C/${report.host.memoryGb.toFixed(0)}G · ${runtimes}`,
    "meta",
  );

  for (const [px, py, pw, ph, heading, subHtml] of [
    [
      p1X,
      p1Y,
      fullW,
      p1H,
      "1. Cold-Open & Full-Read Latency (Log10 ms)",
      '○ empty · <tspan fill="#0969da">●</tspan> 240 · <tspan fill="#0969da">◆</tspan> 5k',
    ],
    [
      p3X,
      p3Y,
      halfW,
      p34H,
      "2. 5k Disk Footprint (MB)",
      "includes -wal / -shm",
    ],
    [
      p4X,
      p4Y,
      halfW,
      p34H,
      "3. Peak RSS at 5k (MB)",
      '<tspan fill="#afb8c1">■</tspan> empty · <tspan fill="#8250df">■</tspan> +ΔRSS',
    ],
  ] as const) {
    rect(px, py, pw, ph, "#ffffff", 'rx="8" stroke="#d0d7de" stroke-width="1"');
    txt(px + 14, py + 24, heading, "panel-title");
    svg.push(
      `<text x="${(px + pw - 14).toFixed(1)}" y="${(py + 23).toFixed(1)}" text-anchor="end" class="panel-sub">${subHtml}</text>`,
    );
    svg.push(
      `<line x1="${String(px)}" y1="${String(py + 37)}" x2="${String(px + pw)}" y2="${String(py + 37)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
  }

  // Linear span ruler in Panel 1

  // Gridlines
  for (const [val, label] of [
    [0.1, "0.1ms"],
    [1, "1ms"],
    [10, "10ms"],
    [100, "100ms"],
    [1000, "1s"],
    [5000, "5s"],
  ] as const) {
    const gx = xOfMs(val);
    const yTop = p1Y + fullPanelHeaderH + 4;
    const yBot = p1Y + fullPanelHeaderH + rows.length * fullRowH + 6;
    svg.push(
      `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
    txt(gx, yBot + 16, label, "tick", "middle");
  }

  for (let frac = 0; frac <= 4; frac++) {
    const val = (mbCeil / 4) * frac;
    const gx = p3PlotX + (val / mbCeil) * p3PlotW;
    const yTop = p3Y + halfPanelHeaderH + 4;
    const yBot = p3Y + halfPanelHeaderH + rows.length * halfRowH + 4;
    svg.push(
      `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
    txt(gx, yBot + 16, `${String(Math.round(val))}M`, "tick", "middle");
  }

  for (let frac = 0; frac <= 4; frac++) {
    const val = (rssCeil / 4) * frac;
    const gx = p4PlotX + (val / rssCeil) * p4PlotW;
    const yTop = p4Y + halfPanelHeaderH + 4;
    const yBot = p4Y + halfPanelHeaderH + rows.length * halfRowH + 4;
    svg.push(
      `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
    txt(gx, yBot + 16, `${String(Math.round(val))}`, "tick", "middle");
  }

  rows.forEach((res, idx) => {
    const isHarness = res.id === "harness";
    const c0 = findCase(res, "empty")?.medianMs ?? 0;
    const c240 = findCase(res, "240")?.medianMs ?? 0;
    const c5k = findCase(res, "5000")?.medianMs ?? 0;
    const ratio = c240 > 0 ? c5k / c240 : 0;
    const bytes5k = findCase(res, "5000")?.storageBytes ?? 0;
    const rss0 = findCase(res, "empty")?.peakRssMb ?? 0;
    const rss5k = findCase(res, "5000")?.peakRssMb ?? 0;
    const deltaRss = Math.max(0, rss5k - rss0);

    const topY1 = p1Y + fullPanelHeaderH + 6 + idx * fullRowH;
    const topY3 = p3Y + halfPanelHeaderH + 6 + idx * halfRowH;

    if (isHarness) {
      rect(p1X + 4, topY1 - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
      rect(p3X + 4, topY3 - 2, halfW - 8, halfRowH - 2, "#eff6ff", 'rx="4"');
      rect(p4X + 4, topY3 - 2, halfW - 8, halfRowH - 2, "#eff6ff", 'rx="4"');
    }

    const nameCls = isHarness ? "row-name-focus" : "row-name";

    // Panel 1 (recent transcript)
    const cy1 = topY1 + fullRowH / 2 - 1;
    txt(p1X + 14, cy1 + 5, res.id, nameCls);
    const x0 = xOfMs(c0);
    const x240 = xOfMs(c240);
    const x5k = xOfMs(c5k);
    const spanColor = isHarness ? "#0550ae" : "#0969da";
    svg.push(
      `<line x1="${x0.toFixed(1)}" y1="${cy1.toFixed(1)}" x2="${x240.toFixed(1)}" y2="${cy1.toFixed(1)}" stroke="#8c959f" stroke-width="2.2"/>`,
      `<line x1="${x240.toFixed(1)}" y1="${cy1.toFixed(1)}" x2="${x5k.toFixed(1)}" y2="${cy1.toFixed(1)}" stroke="${spanColor}" stroke-width="6" stroke-linecap="round"/>`,
      `<circle cx="${x0.toFixed(1)}" cy="${cy1.toFixed(1)}" r="4" fill="#ffffff" stroke="#57606a" stroke-width="2"/>`,
      `<circle cx="${x240.toFixed(1)}" cy="${cy1.toFixed(1)}" r="4.5" fill="#0969da"/>`,
      `<polygon points="${x5k.toFixed(1)},${(cy1 - 5.5).toFixed(1)} ${(x5k + 5.5).toFixed(1)},${cy1.toFixed(1)} ${x5k.toFixed(1)},${(cy1 + 5.5).toFixed(1)} ${(x5k - 5.5).toFixed(1)},${cy1.toFixed(1)}" fill="${spanColor}"/>`,
    );

    txt(p1X + fullW - 14, cy1 + 5, `${fmtMs(c240)} → ${fmtMs(c5k)} (${ratio.toFixed(1)}×)`, "stat", "end");

    // Panel 3
    const cy3 = topY3 + halfRowH / 2 - 1;
    const compactNameCls = isHarness ? "row-name-focus-sm" : "row-name-sm";
    txt(p3X + 12, cy3 + 4, shortLabel(res.id), compactNameCls);
    const mb = bytes5k / 1024 / 1024;
    const wMb = (mb / mbCeil) * p3PlotW;
    const diskColor = mb < 1 ? "#1a7f37" : isHarness ? "#0969da" : "#54aeff";
    rect(p3PlotX, topY3 + 8, Math.max(3, wMb), 16, diskColor, 'rx="3"');
    txt(
      p3X + halfW - 12,
      cy3 + 4,
      `${fmtMb(bytes5k)} · ${storageTag(res)}`,
      mb < 1 ? "stat-good-sm" : "stat-sm",
      "end",
    );

    // Panel 4
    txt(p4X + 12, cy3 + 4, shortLabel(res.id), compactNameCls);
    const wBase = (rss0 / rssCeil) * p4PlotW;
    const wDelta = (deltaRss / rssCeil) * p4PlotW;
    const rssWarn = deltaRss > 500;
    const deltaColor = rssWarn ? "#cf222e" : deltaRss <= 10 ? "#1a7f37" : "#8250df";
    rect(p4PlotX, topY3 + 8, Math.max(2, wBase), 16, "#afb8c1", 'rx="2"');
    rect(p4PlotX + wBase, topY3 + 8, Math.max(2, wDelta), 16, deltaColor, 'rx="2"');
    txt(
      p4X + halfW - 12,
      cy3 + 4,
      `${rss5k.toFixed(0)} MB (+${deltaRss.toFixed(0)})`,
      rssWarn ? "stat-warn-sm" : deltaRss <= 10 ? "stat-good-sm" : "stat-sm",
      "end",
    );
  });

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "DejaVu Sans", "PingFang SC", "Droid Sans Fallback", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  svg { display: block; width: ${String(width)}px; height: ${String(totalH)}px; }
  text { font-variant-numeric: tabular-nums; }
  .title { font-size: 20px; font-weight: 700; fill: #1f2328; letter-spacing: -0.01em; }
  .meta { font-size: 13px; fill: #57606a; font-weight: 500; }
  .panel-title { font-size: 15.5px; font-weight: 700; fill: #1f2328; }
  .panel-sub { font-size: 12.5px; fill: #57606a; font-weight: 500; }
  .tick { font-size: 12px; fill: #57606a; font-weight: 500; }
  .row-name { font-size: 14px; font-weight: 600; fill: #1f2328; }
  .row-name-focus { font-size: 14px; font-weight: 700; fill: #0550ae; }
  .row-name-sm { font-size: 13.5px; font-weight: 600; fill: #1f2328; }
  .row-name-focus-sm { font-size: 13.5px; font-weight: 700; fill: #0550ae; }
  .stat { font-size: 13.5px; font-weight: 600; fill: #1f2328; }
  .stat-warn { font-size: 13.5px; font-weight: 700; fill: #cf222e; }
  .stat-sm { font-size: 13px; font-weight: 600; fill: #1f2328; }
  .stat-warn-sm { font-size: 13px; font-weight: 700; fill: #cf222e; }
  .stat-good-sm { font-size: 13px; font-weight: 700; fill: #1a7f37; }
</style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(totalH)}" viewBox="0 0 ${String(width)} ${String(totalH)}">
${svg.join("\n")}
</svg>
</body>
</html>`;
}

export async function renderCompareChartPng(
  report: CompareReport,
  outputPath: string,
): Promise<string> {
  return renderHtmlSvgToPng(buildCompareChartHtml(report), 860, outputPath);
}

interface TrendSeries {
  readonly label: string;
  readonly color: string;
  readonly read: (entry: HarnessHistoryEntry) => number;
}

const TREND_SERIES: readonly TrendSeries[] = [
  { label: "240 轮最近一页", color: "#0969da", read: (e) => e.turn240Ms },
  { label: "5,000 轮最近一页", color: "#cf222e", read: (e) => e.turn5000Ms },
  { label: "5k / 240 倍率", color: "#bf8700", read: (e) => e.scalingRatio },
  { label: "5k 内存增量 ΔRSS", color: "#8250df", read: (e) => e.deltaRssMb },
];

function shortDateMmDd(iso: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso.slice(5, 10);
  }
}

export function buildTrendChartHtml(entries: readonly HarnessHistoryEntry[]): string {
  const width = 960;
  const height = 380;
  const pad = 12;
  const cardX = pad;
  const cardY = 54;
  const cardW = width - pad * 2;
  const cardH = height - cardY - pad;
  const plotX = cardX + 54;
  const plotY = cardY + 46;
  const plotW = cardW - 54 - 84;
  const plotH = cardH - 46 - 44;

  const svg: string[] = [];
  const txt = (
    x: number,
    y: number,
    value: string,
    cls: string,
    anchor: "start" | "middle" | "end" = "start",
  ) =>
    svg.push(
      `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(value)}</text>`,
    );

  svg.push(`<rect x="0" y="0" width="${String(width)}" height="${String(height)}" fill="#ffffff"/>`);
  txt(pad, 26, "harness 主线性能趋势（相对基线 = 1.0×，越低越快 / 越省内存）", "title");
  if (entries.length > 0) {
    const first = entries[0]!;
    const last = entries.at(-1)!;
    txt(
      pad,
      45,
      `${first.commitSha.slice(0, 7)} (${shortDateMmDd(first.committedAt)}) → ${last.commitSha.slice(0, 7)} (${shortDateMmDd(last.committedAt)}) · 共 ${String(entries.length)} 个主线提交`,
      "meta",
    );
  }

  svg.push(
    `<rect x="${String(cardX)}" y="${String(cardY)}" width="${String(cardW)}" height="${String(cardH)}" fill="#ffffff" rx="8" stroke="#d0d7de" stroke-width="1"/>`,
  );

  // Legend row inside card header
  let lx = cardX + 16;
  const ly = cardY + 21;
  for (const s of TREND_SERIES) {
    svg.push(
      `<line x1="${String(lx)}" y1="${String(ly - 4)}" x2="${String(lx + 16)}" y2="${String(ly - 4)}" stroke="${s.color}" stroke-width="2.5"/>`,
      `<circle cx="${String(lx + 8)}" cy="${String(ly - 4)}" r="3.5" fill="${s.color}"/>`,
    );
    txt(lx + 22, ly, s.label, "legend");
    lx += s.label.length * 12 + 44;
  }
  svg.push(
    `<line x1="${String(cardX)}" y1="${String(cardY + 32)}" x2="${String(cardX + cardW)}" y2="${String(cardY + 32)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
  );

  if (entries.length === 0) {
    txt(cardX + cardW / 2, cardY + cardH / 2, "No mainline history recorded yet", "meta", "middle");
  } else {
    const base = entries[0]!;
    const normalized = TREND_SERIES.map((series) => {
      const baseVal = series.read(base);
      const values = entries.map((entry) => {
        const v = series.read(entry);
        return baseVal > 0 ? v / baseVal : 1;
      });
      return { series, values };
    });

    const allVals = normalized.flatMap((n) => n.values);
    const rawMin = Math.min(1, ...allVals);
    const rawMax = Math.max(1, ...allVals);
    const minY = Math.max(0, Math.floor((rawMin - 0.08) * 10) / 10);
    const maxY = Math.ceil((rawMax + 0.08) * 10) / 10;
    const spanY = Math.max(0.3, maxY - minY);

    const xOfIdx = (idx: number): number =>
      entries.length === 1 ? plotX + plotW / 2 : plotX + (idx / (entries.length - 1)) * plotW;
    const yOfVal = (val: number): number => {
      const clamped = Math.min(maxY, Math.max(minY, val));
      return plotY + plotH - ((clamped - minY) / spanY) * plotH;
    };

    // Horizontal gridlines
    const step = spanY <= 1.0 ? 0.2 : spanY <= 2.0 ? 0.25 : 0.5;
    for (let v = Math.ceil(minY / step) * step; v <= maxY + 1e-6; v += step) {
      const val = Number(v.toFixed(2));
      const gy = yOfVal(val);
      const isBase = Math.abs(val - 1) < 1e-6;
      svg.push(
        `<line x1="${plotX.toFixed(1)}" y1="${gy.toFixed(1)}" x2="${(plotX + plotW).toFixed(1)}" y2="${gy.toFixed(1)}" stroke="${isBase ? "#57606a" : "#eaeef2"}" stroke-width="${isBase ? "1.4" : "1"}" ${isBase ? 'stroke-dasharray="5 4"' : ""} shape-rendering="crispEdges"/>`,
      );
      txt(plotX - 8, gy + 4, `${val.toFixed(val % 1 === 0 ? 1 : 2)}×`, isBase ? "tick-bold" : "tick", "end");
    }

    // X-axis vertical guides and commit labels
    const maxLabels = 9;
    const labelEvery = Math.max(1, Math.ceil(entries.length / maxLabels));
    entries.forEach((entry, idx) => {
      const gx = xOfIdx(idx);
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${plotY.toFixed(1)}" x2="${gx.toFixed(1)}" y2="${(plotY + plotH).toFixed(1)}" stroke="#f6f8fa" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      if (idx % labelEvery === 0 || idx === entries.length - 1) {
        txt(gx, plotY + plotH + 16, entry.commitSha.slice(0, 7), "tick-sha", "middle");
        txt(gx, plotY + plotH + 30, shortDateMmDd(entry.committedAt), "tick", "middle");
      }
    });

    // Curves + points
    const endpoints: Array<{ y: number; text: string; color: string }> = [];
    for (const { series, values } of normalized) {
      const pts = values.map((v, idx) => [xOfIdx(idx), yOfVal(v)] as const);
      const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
      svg.push(
        `<polyline fill="none" stroke="${series.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" points="${poly}"/>`,
      );
      for (const [x, y] of pts) {
        svg.push(
          `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#ffffff" stroke="${series.color}" stroke-width="2"/>`,
        );
      }
      const lastVal = values.at(-1)!;
      const lastPt = pts.at(-1)!;
      endpoints.push({
        y: lastPt[1],
        text: `${lastVal.toFixed(2)}×`,
        color: series.color,
      });
    }

    // De-overlap right-edge endpoint labels cleanly without colliding with X-axis
    endpoints.sort((a, b) => a.y - b.y);
    const maxEndpointY = plotY + plotH - 4;
    if (endpoints.length > 0 && endpoints.at(-1)!.y > maxEndpointY) {
      endpoints.at(-1)!.y = maxEndpointY;
    }
    for (let i = endpoints.length - 2; i >= 0; i--) {
      if (endpoints[i + 1]!.y - endpoints[i]!.y < 15) {
        endpoints[i]!.y = endpoints[i + 1]!.y - 15;
      }
    }
    const labelX = plotX + plotW + 10;
    for (const ep of endpoints) {
      svg.push(
        `<text x="${labelX.toFixed(1)}" y="${(ep.y + 4).toFixed(1)}" class="endpoint" fill="${ep.color}">${escapeHtml(ep.text)}</text>`,
      );
    }
  }

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "DejaVu Sans", "PingFang SC", "Droid Sans Fallback", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  svg { display: block; width: ${String(width)}px; height: ${String(height)}px; }
  text { font-variant-numeric: tabular-nums; }
  .title { font-size: 19px; font-weight: 700; fill: #1f2328; letter-spacing: -0.01em; }
  .meta { font-size: 12.5px; fill: #57606a; font-weight: 500; }
  .legend { font-size: 12.5px; font-weight: 600; fill: #24292f; }
  .tick { font-size: 11.5px; fill: #57606a; font-weight: 500; }
  .tick-bold { font-size: 11.5px; fill: #1f2328; font-weight: 700; }
  .tick-sha { font-size: 11.5px; fill: #1f2328; font-weight: 600; }
  .endpoint { font-size: 12px; font-weight: 700; }
</style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}">
${svg.join("\n")}
</svg>
</body>
</html>`;
}

export async function renderTrendChartPng(
  entries: readonly HarnessHistoryEntry[],
  outputPath: string,
): Promise<string> {
  return renderHtmlSvgToPng(buildTrendChartHtml(entries), 960, outputPath);
}

function wrapSvgDocument(width: number, height: number, body: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "DejaVu Sans", "PingFang SC", "Droid Sans Fallback", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  svg { display: block; width: ${String(width)}px; height: ${String(height)}px; }
  text { font-variant-numeric: tabular-nums; }
  .title { font-size: 20px; font-weight: 700; fill: #1f2328; letter-spacing: -0.01em; }
  .meta { font-size: 13px; fill: #57606a; font-weight: 500; }
  .panel-title { font-size: 15.5px; font-weight: 700; fill: #1f2328; }
  .panel-sub { font-size: 12px; fill: #57606a; font-weight: 500; }
  .tick { font-size: 11.5px; fill: #57606a; font-weight: 500; }
  .row-name { font-size: 13.5px; font-weight: 600; fill: #1f2328; }
  .row-name-focus { font-size: 13.5px; font-weight: 700; fill: #0550ae; }
  .row-sub { font-size: 11px; fill: #57606a; font-weight: 500; }
  .stat { font-size: 12.5px; font-weight: 600; fill: #1f2328; }
  .stat-good { font-size: 12.5px; font-weight: 700; fill: #1a7f37; }
  .stat-warn { font-size: 12.5px; font-weight: 700; fill: #cf222e; }
  .web-value, .web-name { font-size: 15px; font-weight: 650; fill: #1f2328; }
  .web-default, .web-focus { fill: #0550ae; }
  .web-off { fill: #116329; }
</style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}">
${body}
</svg>
</body>
</html>`;
}

function reportHeaderMeta(report: CompareReport): string {
  const runtimes = [
    `Node ${report.host.nodeVersion}`,
    report.host.bunVersion ? `Bun ${report.host.bunVersion}` : "",
    report.host.rustVersion ? report.host.rustVersion.split(" ").slice(0, 2).join(" ") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `${report.commitSha.slice(0, 8)} · ${formatAsiaShanghai(report.createdAt)} · ${String(report.host.cpus)}C/${report.host.memoryGb.toFixed(0)}G · ${runtimes}`;
}

function historyStrategyTag(res: CompareImplementationResult): string {
  const s = res.storage.toLowerCase();
  if (s.includes("sqlite") || s.includes("cursor")) return "SQLite cursor";
  if (s.includes("reverse") || s.includes("tail")) return "JSONL reverse";
  if (s.includes("zstd")) return "zstd full-load";
  if (s.includes("jsonl")) return "full-load slice";
  return res.storage.slice(0, 18);
}

function buildGroupedBarScenarioHtml(
  report: CompareReport,
  options: {
    readonly title: string;
    readonly panelTitle: string;
    readonly panelSub: string;
    readonly rows: readonly CompareImplementationResult[];
    readonly series: readonly { readonly scale: CompareScale; readonly label: string; readonly color: string }[];
    readonly subLabel?: (res: CompareImplementationResult) => string;
  },
): string {
  const width = 860;
  const pad = 12;
  const headerH = 58;
  const panelHeaderH = 50;
  const seriesCount = options.series.length;
  const rowH = Math.max(44, 18 + seriesCount * 15);
  const rows = options.rows;
  const panelW = width - pad * 2;
  const panelH = panelHeaderH + Math.max(1, rows.length) * rowH + 30;
  const totalH = headerH + panelH + pad;

  const svg: string[] = [];
  const rect = (x: number, y: number, w: number, h: number, fill: string, extra = "") =>
    svg.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" fill="${fill}" ${extra}/>`,
    );
  const txt = (
    x: number,
    y: number,
    value: string,
    cls: string,
    anchor: "start" | "middle" | "end" = "start",
  ) =>
    svg.push(
      `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(value)}</text>`,
    );

  rect(0, 0, width, totalH, "#ffffff");
  txt(pad, 26, options.title, "title");
  txt(pad, 46, reportHeaderMeta(report), "meta");

  const px = pad;
  const py = headerH;
  rect(px, py, panelW, panelH, "#ffffff", 'rx="8" stroke="#d0d7de" stroke-width="1"');
  txt(px + 14, py + 24, options.panelTitle, "panel-title");
  svg.push(
    `<text x="${(px + panelW - 14).toFixed(1)}" y="${(py + 23).toFixed(1)}" text-anchor="end" class="panel-sub">${options.panelSub}</text>`,
  );
  svg.push(
    `<line x1="${String(px)}" y1="${String(py + 37)}" x2="${String(px + panelW)}" y2="${String(py + 37)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
  );

  if (rows.length === 0) {
    txt(px + panelW / 2, py + panelH / 2 + 8, "No successful measurements", "meta", "middle");
    return wrapSvgDocument(width, totalH, svg.join("\n"));
  }

  const nameW = 166;
  const statW = seriesCount >= 3 ? 255 : 195;
  const plotX = px + nameW;
  const plotW = panelW - nameW - statW - 14;

  const allVals = rows.flatMap((r) =>
    options.series.map((s) => findCase(r, s.scale)?.medianMs).filter((v): v is number => v !== undefined && v > 0),
  );
  const maxVal = Math.max(10, ...allVals);
  const minVal = Math.min(0.1, ...allVals);
  const useLog = maxVal / Math.max(0.05, minVal) > 25;
  const logMin = Math.log10(Math.max(0.05, Math.min(0.1, minVal)));
  const logMax = Math.log10(Math.max(10, maxVal * 1.25));
  const linCeil = maxVal * 1.15;

  const widthOfMs = (ms: number): number => {
    if (useLog) {
      const clamped = Math.max(Math.pow(10, logMin), ms);
      return ((Math.log10(clamped) - logMin) / (logMax - logMin)) * plotW;
    }
    return (ms / linCeil) * plotW;
  };

  const yTop = py + panelHeaderH + 2;
  const yBot = py + panelHeaderH + rows.length * rowH + 4;

  if (useLog) {
    for (const [val, label] of [
      [0.1, "0.1ms"],
      [1, "1ms"],
      [10, "10ms"],
      [100, "100ms"],
      [1000, "1s"],
      [5000, "5s"],
    ] as const) {
      if (val < Math.pow(10, logMin) * 0.9 || val > Math.pow(10, logMax) * 1.05) continue;
      const gx = plotX + widthOfMs(val);
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      txt(gx, yBot + 16, label, "tick", "middle");
    }
  } else {
    for (let frac = 0; frac <= 4; frac++) {
      const val = (linCeil / 4) * frac;
      const gx = plotX + (val / linCeil) * plotW;
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      txt(gx, yBot + 16, val === 0 ? "0" : fmtMs(val), "tick", "middle");
    }
  }

  rows.forEach((res, idx) => {
    const isHarness = res.id === "harness";
    const topY = py + panelHeaderH + 4 + idx * rowH;
    if (isHarness) {
      rect(px + 4, topY - 2, panelW - 8, rowH - 2, "#eff6ff", 'rx="4"');
    }

    const sub = options.subLabel?.(res);
    if (sub) {
      txt(px + 14, topY + rowH / 2 - 2, res.id, isHarness ? "row-name-focus" : "row-name");
      txt(px + 14, topY + rowH / 2 + 12, sub, "row-sub");
    } else {
      txt(px + 14, topY + rowH / 2 + 4, res.id, isHarness ? "row-name-focus" : "row-name");
    }

    const barH = 10;
    const barGap = 4;
    const barsTotalH = seriesCount * barH + (seriesCount - 1) * barGap;
    const barsStartY = topY + (rowH - barsTotalH) / 2 - 1;
    const statParts: string[] = [];

    options.series.forEach((s, sIdx) => {
      const c = findCase(res, s.scale);
      const by = barsStartY + sIdx * (barH + barGap);
      if (c && c.medianMs > 0) {
        const bw = Math.max(3, widthOfMs(c.medianMs));
        rect(plotX, by, bw, barH, s.color, 'rx="2.5"');
        statParts.push(fmtMs(c.medianMs));
      } else {
        statParts.push("—");
      }
    });

    const failures = res.caseFailures ?? [];
    txt(px + panelW - 14, topY + rowH / 2 + (failures.length ? -5 : 4), statParts.join(" · "), "stat", "end");
    if (failures.length) txt(px + panelW - 14, topY + rowH / 2 + 12,
      caseFailureNotices(failures), "stat-warn", "end");
  });

  return wrapSvgDocument(width, totalH, svg.join("\n"));
}

function isHistoryNavigationReport(report: CompareReport | undefined): boolean {
  return Boolean(report && report.methodologyVersion >= 4);
}

function historyNavigationRows(report: CompareReport): CompareImplementationResult[] {
  return [...report.results].sort((a, b) => {
    if ((a.status === "ok") !== (b.status === "ok")) return a.status === "ok" ? -1 : 1;
    const value = (row: CompareImplementationResult) => {
      const item = findCase(row, "history-back-2500");
      return report.methodologyVersion >= 5 ? item?.metrics?.navigationMs : item?.medianMs;
    };
    return (value(a) ?? Infinity) - (value(b) ?? Infinity);
  });
}

function historyNavigationHeight(rows: readonly CompareImplementationResult[]): number {
  return 54 + Math.max(1, rows.length) * 34 + 30;
}

function buildHistoryNavigationPanel(
  report: CompareReport, x: number, y: number, width: number, number: number,
): string {
  const rows = historyNavigationRows(report);
  const readyFirst = report.methodologyVersion >= 5;
  const height = historyNavigationHeight(rows);
  const headerH = 54;
  const rowH = 34;
  const colors = ["#0969da", "#bf8700", "#8250df", "#1a7f37", "#cf222e"];
  const nameWidth = 148;
  const statWidth = 260;
  const plotX = x + nameWidth;
  const plotWidth = width - nameWidth - statWidth - 28;
  const fmtNavMs = (ms: number) => ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : fmtMs(ms);
  const values = rows.flatMap(row => HISTORY_NAVIGATION_CASES.flatMap(test => {
    const item = findCase(row, test.scale);
    const value = readyFirst ? test.turnsBack > 0 ? item?.metrics?.navigationMs : undefined : item?.medianMs;
    return value === undefined ? [] : [value];
  }));
  const min = Math.min(0.1, ...values.filter(value => value > 0));
  const max = Math.max(10, ...values) * 1.15;
  const logMin = Math.log10(min), logMax = Math.log10(max);
  const at = (value: number) => plotX + (Math.log10(Math.max(min, value)) - logMin) / (logMax - logMin) * plotWidth;
  const svg: string[] = [`<g data-figure="history-navigation-v4">`,
    `<rect data-history-panel="" x="${x}" y="${y}" width="${width}" height="${height}" rx="8" fill="#fff" stroke="#d0d7de" stroke-width="1"/>`];
  const text = (tx: number, ty: number, value: string, cls: string, anchor = "start") =>
    svg.push(`<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(value)}</text>`);
  text(x + 14, y + 24, `${number}. 历史导航：5,000 轮会话（Log10 ms）`, "panel-title");
  const subHtml = readyFirst
    ? '<tspan fill="#bf8700">●</tspan> 回看 120 · <tspan fill="#8250df">●</tspan> 1,000 · <tspan fill="#1a7f37">●</tspan> 2,500 · <tspan fill="#cf222e">●</tspan> 4,500 · 首屏后额外等待'
    : '<tspan fill="#0969da">●</tspan> 最新 · <tspan fill="#bf8700">●</tspan> 120 · <tspan fill="#8250df">●</tspan> 1,000 · <tspan fill="#1a7f37">●</tspan> 2,500 · <tspan fill="#cf222e">●</tspan> 4,500';
  svg.push(`<text x="${(x + width - 14).toFixed(1)}" y="${(y + 23).toFixed(1)}" text-anchor="end" class="panel-sub">${subHtml}</text>`);
  svg.push(`<line x1="${x}" x2="${x + width}" y1="${y + 37}" y2="${y + 37}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`);

  let lastTick = -Infinity;
  const yTop = y + headerH + 4;
  const yBot = y + headerH + Math.max(1, rows.length) * rowH + 4;
  for (let power = Math.ceil(logMin); power <= Math.floor(logMax); power++) {
    const value = 10 ** power, tickX = at(value);
    if (tickX - lastTick < 48) continue;
    lastTick = tickX;
    svg.push(`<line x1="${tickX.toFixed(1)}" x2="${tickX.toFixed(1)}" y1="${yTop}" y2="${yBot}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`);
    text(tickX, yBot + 15, value >= 1000 ? `${value / 1000}s` : `${value}ms`, "tick", "middle");
  }

  rows.forEach((row, index) => {
    const topY = y + headerH + 6 + index * rowH;
    const cy = topY + rowH / 2 - 1;
    if (row.id === "harness") svg.push(`<rect x="${x + 4}" y="${topY - 2}" width="${width - 8}" height="${rowH - 2}" rx="4" fill="#eff6ff"/>`);
    text(x + 14, cy + 5, row.id, row.id === "harness" ? "row-name-focus" : "row-name");
    if (row.status !== "ok") {
      text(x + width - 14, cy + 5, row.status.toUpperCase(), row.status === "error" ? "stat-warn" : "tick", "end");
      return;
    }

    const points: Array<{ x: number; color: string; scale: string }> = [];
    HISTORY_NAVIGATION_CASES.forEach((test, depthIndex) => {
      const item = findCase(row, test.scale);
      if (!item) return;
      const ms = readyFirst && depthIndex > 0 ? item.metrics?.navigationMs : item.medianMs;
      if (ms === undefined) return;
      if (!readyFirst || (depthIndex > 0 && ms > 0)) {
        points.push({ x: at(ms), color: colors[depthIndex]!, scale: test.scale });
      }
    });
    if (points.length > 1) {
      const xs = points.map((p) => p.x);
      svg.push(`<line x1="${Math.min(...xs).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${Math.max(...xs).toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8c959f" stroke-width="2.2" stroke-linecap="round"/>`);
    }
    for (const pt of points) {
      svg.push(`<circle data-depth="${pt.scale}" cx="${pt.x.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="${pt.color}"/>`);
    }

    const latestItem = findCase(row, HISTORY_NAVIGATION_CASES[0]!.scale);
    const firstBackItem = findCase(row, HISTORY_NAVIGATION_CASES[1]!.scale);
    const lastBackItem = findCase(row, HISTORY_NAVIGATION_CASES[HISTORY_NAVIGATION_CASES.length - 1]!.scale);
    if (readyFirst) {
      const openMs = latestItem?.medianMs;
      const navFirst = firstBackItem?.metrics?.navigationMs;
      const navLast = lastBackItem?.metrics?.navigationMs;
      const openPart = openMs !== undefined ? `首屏 ${fmtNavMs(openMs)}` : "—";
      const navPart = navFirst === 0 && navLast === 0
        ? "已加载"
        : navFirst !== undefined && navLast !== undefined
          ? `${fmtNavMs(navFirst)} → ${fmtNavMs(navLast)}`
          : "—";
      svg.push(`<text x="${(x + width - 14).toFixed(1)}" y="${(cy + 5).toFixed(1)}" text-anchor="end" class="stat"><tspan fill="#57606a">${escapeHtml(openPart)}</tspan> <tspan fill="#8c959f">·</tspan> ${escapeHtml(navPart)}</text>`);
    } else {
      const firstMs = latestItem?.medianMs;
      const lastMs = lastBackItem?.medianMs;
      const statStr = firstMs !== undefined && lastMs !== undefined ? `${fmtNavMs(firstMs)} → ${fmtNavMs(lastMs)}` : "—";
      text(x + width - 14, cy + 5, statStr, "stat", "end");
    }
  });
  if (!rows.length) text(x + width / 2, y + 110, "No measurements", "meta", "middle");
  svg.push("</g>");
  return svg.join("\n");
}

function buildHistoryPageChartHtml(report: CompareReport): string {
  if (isHistoryNavigationReport(report)) {
    const width = 860, y = 58;
    const heading = `<text x="12" y="26" class="title">History Navigation · 5,000-turn context</text><text x="12" y="46" class="meta">${escapeHtml(reportHeaderMeta(report))}</text>`;
    return wrapSvgDocument(width, y + historyNavigationHeight(report.results) + 12,
      heading + buildHistoryNavigationPanel(report, 12, y, width - 24, 2));
  }
  const okRows = report.results
    .filter((r) => r.status === "ok")
    .sort((a, b) => {
      const a9 = findCase(a, "page-9-seq")?.medianMs ?? Number.POSITIVE_INFINITY;
      const b9 = findCase(b, "page-9-seq")?.medianMs ?? Number.POSITIVE_INFINITY;
      return a9 - b9;
    });
  const hasDeep = okRows.some((r) => findCase(r, "page-deep-2500") !== undefined);
  const series: Array<{ readonly scale: CompareScale; readonly label: string; readonly color: string }> = [
    { scale: "page-1-30", label: "page-1-30", color: "#0969da" },
    { scale: "page-9-seq", label: "page-9-seq", color: "#8250df" },
  ];
  if (hasDeep) {
    series.push({ scale: "page-deep-2500", label: "page-deep-2500", color: "#1a7f37" });
  }
  const legendHtml = series
    .map((s) => `<tspan fill="${s.color}">■</tspan> ${s.label}`)
    .join(" · ");

  return buildGroupedBarScenarioHtml(report, {
    title: "History Pagination Benchmark (5,000 turns · 30 msgs/page)",
    panelTitle: "1. Pagination Latency (Log10 ms)",
    panelSub: `${legendHtml} · sorted by page-9-seq`,
    rows: okRows,
    series,
    subLabel: historyStrategyTag,
  });
}

function buildAgentStepChartHtml(report: CompareReport): string {
  const okRows = report.results
    .filter((r) => r.status === "ok")
    .sort((a, b) => {
      const a1m = findCase(a, "step-120-turn")?.medianMs ?? Number.POSITIVE_INFINITY;
      const b1m = findCase(b, "step-120-turn")?.medianMs ?? Number.POSITIVE_INFINITY;
      return a1m - b1m;
    });
  const series: Array<{ readonly scale: CompareScale; readonly label: string; readonly color: string }> = [
    { scale: "step-12-turn", label: "step-12-turn", color: "#0969da" },
    { scale: "step-120-turn", label: "step-120-turn", color: "#cf222e" },
  ];
  return buildGroupedBarScenarioHtml(report, {
    title: "Agent Tool Transition (12 / 120 prior turns)",
    panelTitle: "1. Step Transition Latency (stream end → tool → next stream)",
    panelSub:
      '<tspan fill="#0969da">■</tspan> 12 turns · <tspan fill="#cf222e">■</tspan> 120 turns',
    rows: okRows,
    series,
    subLabel: (res) => res.runtime.split(" (")[0] ?? res.runtime,
  });
}

function buildMultiSessionChartHtml(report: CompareReport): string {
  const okRows = report.results
    .filter((r) => (r.status === "ok" && r.cases.length > 0) || r.caseFailures?.length)
    .sort((a, b) => {
      const a32 = findCase(a, "multi-32")?.medianMs ?? Number.POSITIVE_INFINITY;
      const b32 = findCase(b, "multi-32")?.medianMs ?? Number.POSITIVE_INFINITY;
      return a32 - b32;
    });
  const series: Array<{ readonly scale: CompareScale; readonly label: string; readonly color: string }> = [
    { scale: "multi-1", label: "1 session", color: "#0969da" },
    { scale: "multi-5", label: "5 sessions", color: "#bf8700" },
    { scale: "multi-32", label: "32 sessions", color: "#8250df" },
    { scale: "multi-256", label: "256 paced sessions", color: "#cf222e" },
  ];
  return buildGroupedBarScenarioHtml(report, {
    title: "Multi-Session Streaming Benchmark (1 / 5 / 32 / 256)",
    panelTitle: "1. Total Wall-Clock Duration (lower is better)",
    panelSub:
      `<tspan fill="#0969da">■</tspan> 1 · <tspan fill="#bf8700">■</tspan> 5 · <tspan fill="#8250df">■</tspan> 32 · <tspan fill="#cf222e">■</tspan> 256 (one per ${MULTI_SESSION_STRESS_ARRIVAL_MS} ms)`,
    rows: okRows,
    series,
    subLabel: (res) => res.runtime.split(" (")[0] ?? res.runtime,
  });
}

function watchExperienceHeight(rows: readonly CompareImplementationResult[]): number {
  return 156 + Math.max(1, rows.length) * 34;
}

function watchExperiencePanel(rows: readonly CompareImplementationResult[], x: number, y: number, width: number): string {
  const height = watchExperienceHeight(rows);
  const rowH = 34;
  const svg: string[] = ['<g data-figure="watch-experience-v5" role="group" aria-label="原生默认编程回复观看体验，Log10 毫秒，按观看中最长停顿从短到长排列">'];
  const txt = (tx: number, ty: number, value: string, cls: string, anchor = "start", extra = "") =>
    svg.push(`<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" class="${cls}" ${extra}>${escapeHtml(value)}</text>`);
  const metrics = [
    { key: "firstReadableMs", title: "首次可读", color: "#0969da", symbol: "●" },
    { key: "watchPauseMs", title: "最长停顿", color: "#cf222e", symbol: "□" },
    { key: "tailReadableMs", title: "末尾可读", color: "#8250df", symbol: "◇" },
  ];
  const valueOf = (result: CompareImplementationResult, key: string) => {
    const value = result.status === "ok" ? findCase(result, "stream-reply-visible")?.metrics?.[key] : undefined;
    return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const ordered = [...rows].sort((a, b) =>
    (valueOf(a, "watchPauseMs") ?? Infinity) - (valueOf(b, "watchPauseMs") ?? Infinity) || a.id.localeCompare(b.id));
  const values = rows.flatMap(row => metrics.map(metric => valueOf(row, metric.key)));
  const positiveValues = values.filter((value): value is number => value !== undefined && value > 0);
  const hasZero = values.includes(0);
  const logMin = Math.floor(Math.log10(Math.min(1, ...positiveValues)));
  const logMax = Math.max(logMin + 1, Math.ceil(Math.log10(Math.max(1, ...positiveValues))));
  const plotX = x + 112;
  const positiveX = hasZero ? plotX + 28 : plotX;
  const plotEnd = x + width - 286;
  const at = (value: number) => value === 0 ? plotX : positiveX + (Math.log10(value) - logMin) / (logMax - logMin) * (plotEnd - positiveX);
  const rowTop = y + 109;
  const axisY = rowTop + (Math.max(1, rows.length) - 1) * rowH + 20;
  txt(x + 14, y + 61, "编程回复 · 思考 / 工具 / 代码（Log10 ms）", "panel-title");
  metrics.forEach((metric, index) => {
    const statX = x + width - 14 - (2 - index) * 84;
    svg.push(`<text x="${statX}" y="${y + 84}" text-anchor="end" class="tick"><tspan fill="${metric.color}">${metric.symbol}</tspan> ${metric.title}</text>`);
  });
  ordered.forEach((result, index) => {
    if (result.id === "harness") svg.push(`<rect x="${x + 4}" y="${rowTop + index * rowH - 14}" width="${width - 8}" height="${rowH - 2}" rx="4" fill="#eff6ff"/>`);
  });
  const tick = (tickX: number, label: string) => {
    svg.push(`<line x1="${tickX}" x2="${tickX}" y1="${rowTop - 17}" y2="${axisY}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`);
    txt(tickX, axisY + 15, label, "tick", "middle");
  };
  if (hasZero) tick(plotX, "0");
  for (let power = logMin; power <= logMax; power++) {
    const value = 10 ** power;
    tick(at(value), value >= 1000 ? `${value / 1000}s` : `${value}ms`);
  }
  ordered.forEach((result, index) => {
    const cy = rowTop + index * rowH;
    svg.push(`<g data-watch-product="${escapeHtml(result.id)}" role="group" aria-label="${escapeHtml(result.id)}，原生默认编程回复">`);
    txt(x + 14, cy + 5, result.id, result.id === "harness" ? "row-name-focus" : "row-name");
    const points = metrics.flatMap(metric => {
      const value = valueOf(result, metric.key);
      return value === undefined ? [] : [{ ...metric, value, px: at(value) }];
    });
    if (points.length) {
      svg.push(`<line data-watch-line="" x1="${Math.min(...points.map(point => point.px))}" x2="${Math.max(...points.map(point => point.px))}" y1="${cy}" y2="${cy}" stroke="#8c959f" stroke-width="2.2" stroke-linecap="round"/>`);
    }
    for (const point of [...points].reverse()) {
      const attrs = `data-watch-metric="${point.key}" role="img" aria-label="${escapeHtml(`${result.id}，${point.title}：${fmtMs(point.value)}`)}"`;
      if (point.key === "tailReadableMs") {
        svg.push(`<polygon ${attrs} points="${point.px},${cy - 7} ${point.px + 7},${cy} ${point.px},${cy + 7} ${point.px - 7},${cy}" fill="none" stroke="${point.color}" stroke-width="1.7"/>`);
      } else if (point.key === "watchPauseMs") {
        svg.push(`<rect ${attrs} x="${point.px - 4.5}" y="${cy - 4.5}" width="9" height="9" fill="none" stroke="${point.color}" stroke-width="1.7"/>`);
      } else {
        svg.push(`<circle ${attrs} cx="${point.px}" cy="${cy}" r="2.8" fill="${point.color}"/>`);
      }
    }
    metrics.forEach((metric, metricIndex) => {
      const value = valueOf(result, metric.key);
      const label = value !== undefined ? fmtMs(value) : result.status === "ok" ? "—" : result.status.toUpperCase();
      txt(x + width - 14 - (2 - metricIndex) * 84, cy + 5, label, result.status === "error" ? "stat-warn" : "stat", "end", `data-watch-value="${metric.key}"`);
    });
    svg.push("</g>");
  });
  if (!ordered.length) txt(x + 14, rowTop + 5, "No measurements", "meta");
  txt(x + 14, y + height - 12, "点的位置表示耗时 · 灰线连接同一实现的三个点", "tick");
  svg.push("</g>");
  return svg.join("\n");
}

function buildWebStreamRenderChartHtml(report: CompareReport): string {
  if (report.methodologyVersion >= 5) {
    const width = 860;
    const panelHeight = watchExperienceHeight(report.results);
    const height = 58 + panelHeight + 12;
    return wrapSvgDocument(width, height, [
      `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
      `<text x="12" y="26" class="title">Web 回复观看体验</text>`,
      `<text x="12" y="46" class="meta">${escapeHtml(reportHeaderMeta(report))}</text>`,
      `<rect x="12" y="58" width="836" height="${panelHeight}" rx="8" fill="#ffffff" stroke="#d0d7de"/>`,
      `<text x="26" y="82" class="panel-title">原生默认显示（ms，越低越好）</text>`,
      `<text x="834" y="82" text-anchor="end" class="panel-sub">各次运行取中位数 · 按编程回复停顿从短到长</text>`,
      `<line x1="12" x2="848" y1="95" y2="95" stroke="#eaeef2"/>`,
      watchExperiencePanel(report.results, 12, 58, 836),
    ].join("\n"));
  }
  const rows = report.results
    .filter((r) => r.status === "ok")
    .sort((a, b) => a.id.localeCompare(b.id));

  const paired = rows.some((res) => findCase(res, "stream-reply-visible-unsmoothed"));
  const width = 860;
  const pad = 12;
  const gap = 14;
  const halfW = (width - pad * 2 - gap) / 2;
  const headerH = paired ? 80 : 58;
  const panelHeaderH = 48;
  const rowH = paired ? 54 : 34;
  const panelH = panelHeaderH + Math.max(1, rows.length) * rowH + 28;
  const totalH = headerH + panelH * (paired ? 3 : 2) + gap * (paired ? 2 : 1) + pad;

  const svg: string[] = [];
  const rect = (x: number, y: number, w: number, h: number, fill: string, extra = "") =>
    svg.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" fill="${fill}" ${extra}/>`,
    );
  const txt = (
    x: number,
    y: number,
    value: string,
    cls: string,
    anchor: "start" | "middle" | "end" = "start",
  ) =>
    svg.push(
      `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(value)}</text>`,
    );

  rect(0, 0, width, totalH, "#ffffff");
  txt(pad, 26, "Visible Web Chat Reply (timed stream · Chromium)", "title");
  txt(pad, 46, reportHeaderMeta(report), "meta");

  if (paired) {
    svg.push(`<text x="${pad}" y="66" class="panel-sub"><tspan fill="#0969da">■</tspan> Default median + sample range · <tspan fill="#1a7f37">◆</tspan> Smoothing off median + sample range</text>`);
  }
  const panels = [
    ...(paired ? [{
      col: 0, row: -1, title: "Slowest visible update", sub: "scheduled update → viewport",
      metric: "slowestUpdateMs", color: (_v: number, isHarness: boolean) => isHarness ? "#0550ae" : "#0969da",
      fmt: (v: number) => fmtMs(v), minCeil: 50,
    }] : []),
    {
      col: 0,
      row: 0,
      title: "1. First visible text",
      sub: "scheduled update → viewport",
      metric: "firstVisibleMs",
      color: (_v: number, isHarness: boolean) => (isHarness ? "#0550ae" : "#0969da"),
      fmt: (v: number) => fmtMs(v),
      minCeil: 20,
    },
    {
      col: 1,
      row: 0,
      title: "2. Final visible text",
      sub: "scheduled update → viewport",
      metric: "tailLatencyMs",
      color: (v: number, isHarness: boolean) => (v > 100 ? "#cf222e" : isHarness ? "#0550ae" : "#8250df"),
      fmt: (v: number) => fmtMs(v),
      minCeil: 50,
    },
    {
      col: 0,
      row: 1,
      title: "3. Frames over 25 ms",
      sub: "during the replay",
      metric: "overBudgetFrames",
      color: (v: number) => (v === 0 ? "#1a7f37" : v >= 3 ? "#cf222e" : "#bf8700"),
      fmt: (v: number) => `${String(Math.round(v))}`,
      minCeil: 4,
    },
    {
      col: 1,
      row: 1,
      title: "4. Max Frame Gap (ms)",
      sub: "rAF worst frame",
      metric: "maxFrameGapMs",
      color: (v: number) => (v <= 20 ? "#1a7f37" : v > 50 ? "#cf222e" : "#bf8700"),
      fmt: (v: number) => fmtMs(v),
      minCeil: 50,
    },
  ] as const;

  for (const panel of panels) {
    const px = pad + panel.col * (halfW + gap);
    const py = headerH + (panel.row + (paired ? 1 : 0)) * (panelH + gap);
    const panelW = panel.row === -1 ? width - pad * 2 : halfW;
    rect(px, py, panelW, panelH, "#ffffff", 'rx="8" stroke="#d0d7de" stroke-width="1"');
    txt(px + 14, py + 24, panel.title, "panel-title");
    txt(px + panelW - 14, py + 23, panel.sub, "panel-sub", "end");
    svg.push(
      `<line x1="${String(px)}" y1="${String(py + 36)}" x2="${String(px + panelW)}" y2="${String(py + 36)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );

    if (rows.length === 0) {
      txt(px + panelW / 2, py + panelH / 2 + 8, "No successful measurements", "meta", "middle");
      continue;
    }

    const nameW = 92;
    const statW = paired ? 106 : 76;
    const plotX = px + nameW;
    const plotW = panelW - nameW - statW - 12;

    const vals = rows.map((r) => findCase(r, "stream-reply-visible")?.metrics?.[panel.metric] ?? 0);
    const offVals = paired ? rows.flatMap((r) => {
      const item = findCase(r, "stream-reply-visible-unsmoothed");
      return item ? [item.metrics?.[panel.metric] ?? 0, ...(item.metricSamples ?? []).map(sample => sample[panel.metric] ?? 0)] : [];
    }) : [];
    const defaultSamples = rows.flatMap(r => findCase(r, "stream-reply-visible")?.metricSamples?.map(sample => sample[panel.metric] ?? 0) ?? []);
    const maxVal = Math.max(panel.minCeil, ...vals, ...offVals, ...(paired ? defaultSamples : []));
    const ceil = maxVal * 1.15;

    for (let frac = 0; frac <= 4; frac++) {
      const val = (ceil / 4) * frac;
      const gx = plotX + (val / ceil) * plotW;
      const yTop = py + panelHeaderH + 2;
      const yBot = py + panelHeaderH + rows.length * rowH + 2;
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      const tickStr = val >= 100 ? String(Math.round(val)) : val.toFixed(val % 1 === 0 ? 0 : 1);
      txt(gx, yBot + 15, tickStr, "tick", "middle");
    }

    rows.forEach((res, idx) => {
      const isHarness = res.id === "harness";
      const topY = py + panelHeaderH + 4 + idx * rowH;
      if (isHarness) {
        rect(px + 4, topY - 2, panelW - 8, rowH - 2, "#eff6ff", 'rx="4"');
      }
      const cy = topY + rowH / 2 - 1;
      txt(px + 12, cy + 4, shortLabel(res.id), isHarness ? "row-name-focus" : "row-name");
      const val = findCase(res, "stream-reply-visible")?.metrics?.[panel.metric] ?? 0;
      const bw = val > 0 ? Math.max(3, (val / ceil) * plotW) : 2;
      rect(plotX, topY + 8, bw, 15, panel.color(val, isHarness), 'rx="3"');
      if (paired) {
        const item = findCase(res, "stream-reply-visible");
        const samples = (item?.metricSamples ?? []).map(sample => sample[panel.metric] ?? val);
        const low = Math.min(val, ...samples), high = Math.max(val, ...samples);
        svg.push(`<line x1="${plotX + low / ceil * plotW}" x2="${plotX + high / ceil * plotW}" y1="${topY + 15}" y2="${topY + 15}" stroke="#24292f" stroke-width="2"/>`);
        txt(px + panelW - 12, topY + 19, `Default ${panel.fmt(val)}`, "stat", "end");
        const off = findCase(res, "stream-reply-visible-unsmoothed");
        if (off) {
          const value = off.metrics?.[panel.metric] ?? 0;
          const samples = (off.metricSamples ?? []).map(sample => sample[panel.metric] ?? value);
          const low = Math.min(value, ...samples), high = Math.max(value, ...samples);
          const x = plotX + value / ceil * plotW, y = topY + 36;
          svg.push(`<line x1="${plotX + low / ceil * plotW}" x2="${plotX + high / ceil * plotW}" y1="${y}" y2="${y}" stroke="#1a7f37" stroke-width="2"/>`);
          svg.push(`<polygon points="${x},${y - 5} ${x + 5},${y} ${x},${y + 5} ${x - 5},${y}" fill="#1a7f37"/>`);
          txt(px + panelW - 12, y + 4, `Off ${panel.fmt(value)}`, "stat-good", "end");
        }
      } else {
        txt(px + panelW - 12, cy + 4, panel.fmt(val), "stat", "end");
      }
    });
  }

  return wrapSvgDocument(width, totalH, svg.join("\n"));
}

export async function renderScenarioChartPng(
  scenario: CompareScenario,
  report: CompareReport,
  outPath: string,
): Promise<string> {
  if (scenario === "session-open") {
    return renderCompareChartPng(report, outPath);
  }
  const html =
    scenario === "history-page"
      ? buildHistoryPageChartHtml(report)
      : scenario === "agent-step"
        ? buildAgentStepChartHtml(report)
        : scenario === "multi-session"
          ? buildMultiSessionChartHtml(report)
          : buildWebStreamRenderChartHtml(report);
  return renderHtmlSvgToPng(html, 860, outPath);
}

export interface MasterOverviewReports {
  readonly sessionOpen: CompareReport;
  readonly historyPage?: CompareReport;
  readonly agentStep?: CompareReport;
  readonly multiSession?: CompareReport;
  readonly webStreamRender?: CompareReport;
}

export function buildMasterOverviewHtml(reports: MasterOverviewReports): string {
  const sortWithStatus = (
    rows: readonly CompareImplementationResult[],
    metric: (r: CompareImplementationResult) => number,
  ) =>
    [...rows].sort((a, b) => {
      const aOk = a.status === "ok" || a.status === "partial" ? 0 : 1;
      const bOk = b.status === "ok" || b.status === "partial" ? 0 : 1;
      if (aOk !== bOk) return aOk - bOk;
      return metric(a) - metric(b);
    });

  const openRows = sortWithStatus(
    reports.sessionOpen.results.filter((r) => (r.status === "ok" && findCase(r, "5000")) || r.status !== "ok"),
    (r) => findCase(r, "5000")?.medianMs ?? 1e9,
  );

  const diskRows = sortWithStatus(
    openRows,
    (r) => findCase(r, "5000")?.storageBytes ?? Infinity,
  );

  const rssRows = sortWithStatus(
    openRows,
    (r) => findCase(r, "5000")?.peakRssMb ?? Infinity,
  );

  const navigationV4 = isHistoryNavigationReport(reports.historyPage);
  const pageRows = navigationV4 ? historyNavigationRows(reports.historyPage!) : sortWithStatus(
    (reports.historyPage?.results ?? []).filter(
      (r) => (r.status === "ok" && findCase(r, "page-9-seq")) || r.status !== "ok",
    ),
    (r) => findCase(r, "page-9-seq")?.medianMs ?? 1e9,
  );

  const stepRows = sortWithStatus(
    (reports.agentStep?.results ?? []).filter(
      (r) => (r.status === "ok" && findCase(r, "step-120-turn")) || r.status !== "ok",
    ),
    (r) => findCase(r, "step-120-turn")?.medianMs ?? 1e9,
  );

  const multiRows = sortWithStatus(
    (reports.multiSession?.results ?? []).filter(
      (r) => (r.status === "ok" && findCase(r, "multi-1")) || r.status !== "ok",
    ),
    (r) => findCase(r, "multi-32")?.medianMs ?? Infinity,
  );

  const webRows = reports.webStreamRender?.results ?? [];

  const width = 960;
  const pad = 12;
  const gap = 14;
  const fullW = width - pad * 2;
  const halfW = (fullW - gap) / 2;
  const headerH = 58;
  const fullPanelHeaderH = 54;
  const halfPanelHeaderH = 50;
  const fullRowH = 34;
  const halfRowH = 34;

  const p1H = fullPanelHeaderH + Math.max(1, openRows.length) * fullRowH + 30;
  const hasPage = pageRows.length > 0;
  const p2H = hasPage ? navigationV4 ? historyNavigationHeight(pageRows) : fullPanelHeaderH + pageRows.length * fullRowH + 30 : 0;
  const hasStep = stepRows.length > 0;
  const p3H = hasStep ? fullPanelHeaderH + stepRows.length * fullRowH + 30 : 0;
  const hasMulti = multiRows.length > 0;
  const pMultiH = hasMulti ? fullPanelHeaderH + multiRows.length * fullRowH + 30 : 0;
  const hasWeb = webRows.length > 0;
  const watchWeb = (reports.webStreamRender?.methodologyVersion ?? 0) >= 5;
  const pairedWeb = webRows.some(res => findCase(res, "stream-reply-visible-unsmoothed"));
  const p4H = hasWeb ? watchWeb ? watchExperienceHeight(webRows) : fullPanelHeaderH + webRows.length * fullRowH + 30 : 0;
  const p56H = halfPanelHeaderH + Math.max(1, openRows.length) * halfRowH + 30;
  const totalH =
    headerH +
    p1H +
    (hasPage ? gap + p2H : 0) +
    (hasStep ? gap + p3H : 0) +
    (hasMulti ? gap + pMultiH : 0) +
    (hasWeb ? gap + p4H : 0) +
    gap +
    p56H +
    pad;

  const p1X = pad;
  const p1Y = headerH;
  const p2X = pad;
  const p2Y = p1Y + p1H + gap;
  const p3X = pad;
  const p3Y = hasPage ? p2Y + p2H + gap : p2Y;
  const pMultiX = pad;
  const pMultiY = hasStep ? p3Y + p3H + gap : p3Y;
  const p4X = pad;
  const p4Y = hasMulti ? pMultiY + pMultiH + gap : pMultiY;
  const p5X = pad;
  const p5Y = hasWeb ? p4Y + p4H + gap : p4Y;
  const p6X = pad + halfW + gap;
  const p6Y = p5Y;

  const svg: string[] = [];
  const rect = (x: number, y: number, w: number, h: number, fill: string, extra = "") =>
    svg.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" fill="${fill}" ${extra}/>`,
    );
  const txt = (
    x: number,
    y: number,
    val: string,
    cls: string,
    anchor: "start" | "middle" | "end" = "start",
  ) =>
    svg.push(
      `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeHtml(val)}</text>`,
    );
  const statusBadge = (res: CompareImplementationResult, x: number, y: number) =>
    txt(x, y, res.status.toUpperCase(), res.status === "error" ? "stat-warn" : "tick", "end");

  rect(0, 0, width, totalH, "#ffffff");
  txt(pad, 26, "跨实现性能总览（冷打开 · 翻页 · 请求调度 · 多 Session 并发 · 流式渲染）", "title");
  txt(
    pad,
    46,
    "历史：240 / 5,000 轮 · 工具调用：12 / 120 轮历史 · 多会话：1 / 5 / 32 / 256 · Web：可见回复",
    "meta",
  );

  const panels: Array<readonly [number, number, number, number, string, string]> = [
    [
      p1X,
      p1Y,
      fullW,
      p1H,
      "1. 会话恢复到最近一页就绪（Log10 ms）",
      '○ 空 · <tspan fill="#0969da">●</tspan> 240轮 · <tspan fill="#0969da">◆</tspan> 5k轮',
    ],
  ];
  let nextIdx = 2;
  if (hasPage && navigationV4) nextIdx++;
  if (hasPage && !navigationV4) {
    panels.push([
      p2X,
      p2Y,
      fullW,
      p2H,
      `${String(nextIdx++)}. 向上翻页：5,000 轮会话，每页 30 条（Log10 ms）`,
      '<tspan fill="#0969da">●</tspan> 第1页 · <tspan fill="#8250df">◆</tspan> 连续9页(270条) · <tspan fill="#1a7f37">▲</tspan> 深跳@2500',
    ]);
  }
  if (hasStep) {
    panels.push([
      p3X,
      p3Y,
      fullW,
      p3H,
      `${String(nextIdx++)}. 请求构建与单步调度（Log10 ms）`,
      '<tspan fill="#0969da">●</tspan> 12 轮 · <tspan fill="#1a7f37">●</tspan> 120 轮',
    ]);
  }
  if (hasMulti) {
    panels.push([
      pMultiX,
      pMultiY,
      fullW,
      pMultiH,
      `${String(nextIdx++)}. 多会话流式执行总耗时（Log10 ms）`,
      `<tspan fill="#0969da">●</tspan> 1 · <tspan fill="#bf8700">●</tspan> 5 并发 · <tspan fill="#8250df">▲</tspan> 32 并发 · <tspan fill="#cf222e">◆</tspan> 256 每 ${MULTI_SESSION_STRESS_ARRIVAL_MS} ms 提交`,
    ]);
  }
  if (hasWeb) {
    panels.push([
      p4X,
      p4Y,
      fullW,
      p4H,
      `${String(nextIdx++)}. ${watchWeb ? "Web 回复观看体验（ms，越低越好）" : "Web 流式回复最慢一次更新（Log10 ms）"}`,
      watchWeb ? "原生默认显示 · 各次运行取中位数 · 按编程回复停顿从短到长" : pairedWeb
        ? '<tspan fill="#1a7f37">◆</tspan> 关闭平滑 · <tspan fill="#0969da">●</tspan> 默认显示 · 按默认显示排序'
        : '<tspan fill="#0969da">●</tspan> 默认显示 · 按默认显示排序',
    ]);
  }
  panels.push(
    [p5X, p5Y, halfW, p56H, `${String(nextIdx++)}. 5,000 轮盘上体积（MB）`, "含 -wal / -shm"],
    [
      p6X,
      p6Y,
      halfW,
      p56H,
      `${String(nextIdx)}. 5,000 轮峰值内存 RSS（MB）`,
      '<tspan fill="#afb8c1">■</tspan> 空会话 · <tspan fill="#8250df">■</tspan> +增量RSS',
    ],
  );

  for (const [px, py, pw, ph, heading, subHtml] of panels) {
    const panelMarker = hasWeb && py === p4Y ? ' data-web-panel=""'
      : hasPage && py === p2Y ? ' data-history-panel=""' : "";
    rect(px, py, pw, ph, "#ffffff", `rx="8" stroke="#d0d7de" stroke-width="1"${panelMarker}`);
    svg.push(`<text x="${(px + 14).toFixed(1)}" y="${(py + 24).toFixed(1)}" class="panel-title">${heading}</text>`);
    svg.push(
      `<text x="${(px + pw - 14).toFixed(1)}" y="${(py + 23).toFixed(1)}" text-anchor="end" class="panel-sub">${subHtml}</text>`,
    );
    svg.push(
      `<line x1="${String(px)}" y1="${String(py + 37)}" x2="${String(px + pw)}" y2="${String(py + 37)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
  }

  const fullNameW = 148;
  const p1StatW = 315;
  const p1PlotX = p1X + fullNameW;
  const p1PlotW = fullW - fullNameW - p1StatW - 14;
  const MIN_MS = 0.04;
  const MAX_MS = Math.max(6000, ...[...openRows, ...(navigationV4 ? [] : pageRows)].flatMap((result) => result.cases.map((item) => item.medianMs * 1.1)));
  const logMin = Math.log10(MIN_MS);
  const logMax = Math.log10(MAX_MS);
  const xOfMsFull = (ms: number) =>
    p1PlotX +
    ((Math.log10(Math.min(MAX_MS, Math.max(MIN_MS, ms))) - logMin) / (logMax - logMin)) * p1PlotW;


  const fullGrids: Array<readonly [number, number]> = [[p1Y, openRows.length]];
  if (hasPage && !navigationV4) fullGrids.push([p2Y, pageRows.length]);
  for (const [py, rowLen] of fullGrids) {
    for (const [val, label] of [
      [0.1, "0.1ms"],
      [1, "1ms"],
      [10, "10ms"],
      [100, "100ms"],
      [1000, "1s"],
      [5000, "5s"],
    ] as const) {
      const gx = xOfMsFull(val);
      const yTop = py + fullPanelHeaderH + 4;
      const yBot = py + fullPanelHeaderH + rowLen * fullRowH + 4;
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      txt(gx, yBot + 15, label, "tick", "middle");
    }
  }

  openRows.forEach((res, idx) => {
    const isH = res.id === "harness";
    const topY = p1Y + fullPanelHeaderH + 6 + idx * fullRowH;
    if (isH) rect(p1X + 4, topY - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
    const cy = topY + fullRowH / 2 - 1;
    txt(p1X + 14, cy + 5, res.id, isH ? "row-name-focus" : "row-name");
    if (res.status !== "ok") {
      statusBadge(res, p1X + fullW - 14, cy + 5);
      return;
    }
    const c0 = findCase(res, "empty")?.medianMs ?? 0;
    const c240 = findCase(res, "240")?.medianMs ?? 0;
    const c5k = findCase(res, "5000")?.medianMs ?? 0;
    const ratio = c240 > 0 ? c5k / c240 : 0;
    const x0 = xOfMsFull(c0);
    const x240 = xOfMsFull(c240);
    const x5k = xOfMsFull(c5k);
    const col = isH ? "#0550ae" : "#0969da";
    svg.push(
      `<line x1="${x0.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x240.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8c959f" stroke-width="2"/>`,
      `<line x1="${x240.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x5k.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${col}" stroke-width="5.5" stroke-linecap="round"/>`,
      `<circle cx="${x0.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.8" fill="#ffffff" stroke="#57606a" stroke-width="1.8"/>`,
      `<circle cx="${x240.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="#0969da"/>`,
      `<polygon points="${x5k.toFixed(1)},${(cy - 5).toFixed(1)} ${(x5k + 5).toFixed(1)},${cy.toFixed(1)} ${x5k.toFixed(1)},${(cy + 5).toFixed(1)} ${(x5k - 5).toFixed(1)},${cy.toFixed(1)}" fill="${col}"/>`,
    );
    txt(p1X + fullW - 14, cy + 5, `${fmtMs(c240)} → ${fmtMs(c5k)} (${ratio.toFixed(1)}×)`, "stat", "end");
  });

  if (hasPage && navigationV4) {
    svg.push(buildHistoryNavigationPanel(reports.historyPage!, p2X, p2Y, fullW, 2));
  }
  if (hasPage && !navigationV4) {
    pageRows.forEach((res, idx) => {
      const isH = res.id === "harness";
      const p1 = findCase(res, "page-1-30")?.medianMs ?? 0;
      const p9 = findCase(res, "page-9-seq")?.medianMs ?? 0;
      const pd = findCase(res, "page-deep-2500")?.medianMs;
      const topY = p2Y + fullPanelHeaderH + 6 + idx * fullRowH;
      if (isH) rect(p2X + 4, topY - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
      const cy = topY + fullRowH / 2 - 1;
      const tag = res.storage.includes("zstd")
        ? "zstd"
        : res.storage.includes("SQLite")
          ? "SQLite"
          : "JSONL";
      svg.push(
        `<text x="${(p2X + 14).toFixed(1)}" y="${(cy + 5).toFixed(1)}" class="${isH ? "row-name-focus" : "row-name"}">${escapeHtml(res.id)} <tspan class="tick">(${tag})</tspan></text>`,
      );
      if (res.status !== "ok") {
        statusBadge(res, p2X + fullW - 14, cy + 5);
        return;
      }
      const x1 = xOfMsFull(p1);
      const x9 = xOfMsFull(p9);
      svg.push(
        `<line x1="${x1.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x9.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8250df" stroke-width="5" stroke-linecap="round"/>`,
        `<circle cx="${x1.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="#0969da"/>`,
        `<polygon points="${x9.toFixed(1)},${(cy - 5).toFixed(1)} ${(x9 + 5).toFixed(1)},${cy.toFixed(1)} ${x9.toFixed(1)},${(cy + 5).toFixed(1)} ${(x9 - 5).toFixed(1)},${cy.toFixed(1)}" fill="#8250df"/>`,
      );
      if (pd !== undefined) {
        const xd = xOfMsFull(pd);
        svg.push(
          `<polygon points="${xd.toFixed(1)},${(cy - 5).toFixed(1)} ${(xd + 4.5).toFixed(1)},${(cy + 4).toFixed(1)} ${(xd - 4.5).toFixed(1)},${(cy + 4).toFixed(1)}" fill="#1a7f37"/>`,
        );
      }
      txt(
        p2X + fullW - 14,
        cy + 5,
        `${fmtMs(p1)} → ${fmtMs(p9)}${pd !== undefined ? ` · 深跳 ${fmtMs(pd)}` : ""}`,
        p9 > 1000 ? "stat-warn" : "stat",
        "end",
      );
    });
  }

  if (hasStep) {
    const p3PlotX = p3X + fullNameW;
    const p3PlotW = fullW - fullNameW - p1StatW - 14;
    const maxStepMs = Math.max(
      1000,
      ...stepRows.map((r) =>
        Math.max(
          findCase(r, "step-120-turn")?.medianMs ?? 0,
        ),
      ),
    );
    const logMin3 = Math.log10(1);
    const logMax3 = Math.log10(maxStepMs * 1.4);
    const xOfMs3 = (ms: number) =>
      p3PlotX +
      ((Math.log10(Math.max(1, Math.min(maxStepMs * 1.4, ms))) - logMin3) /
        (logMax3 - logMin3)) *
        p3PlotW;
    for (const [val, lbl] of [
      [1, "1ms"],
      [10, "10ms"],
      [100, "100ms"],
      [1000, "1s"],
      [5000, "5s"],
    ] as const) {
      if (val > maxStepMs * 1.2) continue;
      const gx = xOfMs3(val);
      const yTop = p3Y + fullPanelHeaderH + 4;
      const yBot = p3Y + fullPanelHeaderH + stepRows.length * fullRowH + 4;
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      txt(gx, yBot + 14, lbl, "tick", "middle");
    }
    stepRows.forEach((res, idx) => {
      const isH = res.id === "harness";
      const shortMs = findCase(res, "step-12-turn")?.medianMs ?? 0;
      const longMs = findCase(res, "step-120-turn")?.medianMs ?? 0;
      const topY = p3Y + fullPanelHeaderH + 6 + idx * fullRowH;
      if (isH) rect(p3X + 4, topY - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
      const cy = topY + fullRowH / 2 - 1;
      txt(p3X + 14, cy + 5, res.id, isH ? "row-name-focus" : "row-name");
      if (res.status !== "ok") {
        statusBadge(res, p3X + fullW - 14, cy + 5);
        return;
      }
      const xShort = xOfMs3(shortMs);
      const xLong = xOfMs3(longMs);
      svg.push(
        `<line x1="${xShort.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${xLong.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8c959f" stroke-width="2.2" stroke-linecap="round"/>`,
      );
      svg.push(
        `<circle cx="${xShort.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="#0969da"/>`,
        `<circle cx="${xLong.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="#1a7f37"/>`,
      );
      txt(p3X + fullW - 14, cy + 5, `${fmtMs(shortMs)} → ${fmtMs(longMs)}`, "stat", "end");
    });
  }

  if (hasMulti) {
    const pMultiNameW = 195;
    const pMultiStatW = 370;
    const pMultiStatGap = 24;
    const pMultiPlotX = pMultiX + pMultiNameW;
    const pMultiPlotW = fullW - pMultiNameW - pMultiStatW - pMultiStatGap - 14;
    const fmtMultiMs = (ms: number) => ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : fmtMs(ms);
    const maxMultiMs = Math.max(
      15_000,
      ...multiRows.map((r) =>
        Math.max(
          findCase(r, "multi-5")?.medianMs ?? 0,
          findCase(r, "multi-32")?.medianMs ?? 0,
          findCase(r, "multi-256")?.medianMs ?? 0,
        ),
      ),
    );
    const logMinM = Math.log10(10);
    const logMaxM = Math.log10(maxMultiMs * 1.35);
    const xOfMsM = (ms: number) =>
      pMultiPlotX +
      ((Math.log10(Math.max(10, Math.min(maxMultiMs * 1.35, ms))) - logMinM) /
        (logMaxM - logMinM)) *
        pMultiPlotW;
    for (const [val, lbl] of [
      [10, "10ms"],
      [100, "100ms"],
      [1000, "1s"],
      [10000, "10s"],
      [60000, "60s"],
    ] as const) {
      if (val > maxMultiMs * 1.25) continue;
      const gx = xOfMsM(val);
      const yTop = pMultiY + fullPanelHeaderH + 4;
      const yBot = pMultiY + fullPanelHeaderH + multiRows.length * fullRowH + 4;
      svg.push(
        `<line x1="${gx.toFixed(1)}" y1="${String(yTop)}" x2="${gx.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      );
      txt(gx, yBot + 14, lbl, "tick", "middle");
    }
    multiRows.forEach((res, idx) => {
      const isH = res.id === "harness";
      const c1 = findCase(res, "multi-1");
      const c5 = findCase(res, "multi-5");
      const c32 = findCase(res, "multi-32");
      const c256 = findCase(res, "multi-256");
      const m1 = c1?.medianMs;
      const m5 = c5?.medianMs;
      const m32 = c32?.medianMs;
      const m256 = c256?.medianMs;
      const topY = pMultiY + fullPanelHeaderH + 6 + idx * fullRowH;
      if (isH) rect(pMultiX + 4, topY - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
      const cy = topY + fullRowH / 2 - 1;
      const tag = res.storage.includes("zstd")
        ? "zstd"
        : res.storage.includes("SQLite")
          ? "SQLite"
          : "JSONL";
      svg.push(
        `<text x="${(pMultiX + 14).toFixed(1)}" y="${(cy + 5).toFixed(1)}" class="${isH ? "row-name-focus" : "row-name"}">${escapeHtml(res.id)} <tspan class="tick">(${tag})</tspan></text>`,
      );
      const failures = res.caseFailures ?? [];
      if (res.status !== "ok" && failures.length === 0) {
        statusBadge(res, pMultiX + fullW - 14, cy + 5);
        return;
      }
      const pts = [m1, m5, m32, m256].filter((v): v is number => v !== undefined && v > 0);
      if (pts.length > 0) {
        const xs = pts.map((v) => xOfMsM(v));
        svg.push(
          `<line x1="${Math.min(...xs).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${Math.max(...xs).toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8c959f" stroke-width="2.2" stroke-linecap="round"/>`,
        );
      }
      if (m1 !== undefined && m1 > 0) {
        svg.push(`<circle cx="${xOfMsM(m1).toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="#0969da"/>`);
      }
      if (m5 !== undefined && m5 > 0) {
        svg.push(`<circle cx="${xOfMsM(m5).toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="#bf8700"/>`);
      }
      if (m32 !== undefined && m32 > 0) {
        const x = xOfMsM(m32);
        svg.push(
          `<polygon points="${x.toFixed(1)},${(cy - 5).toFixed(1)} ${(x + 4.5).toFixed(1)},${(cy + 4).toFixed(1)} ${(x - 4.5).toFixed(1)},${(cy + 4).toFixed(1)}" fill="#8250df"/>`,
        );
      }
      if (m256 !== undefined && m256 > 0) {
        const x = xOfMsM(m256);
        svg.push(
          `<polygon points="${x.toFixed(1)},${(cy - 5).toFixed(1)} ${(x + 5).toFixed(1)},${cy.toFixed(1)} ${x.toFixed(1)},${(cy + 5).toFixed(1)} ${(x - 5).toFixed(1)},${cy.toFixed(1)}" fill="#cf222e"/>`,
        );
      }
      const focus = c256 ?? c32 ?? c5 ?? c1;
      const tps = focus?.metrics?.turnsPerSec;
      const p95 = focus?.metrics?.stepP95Ms;
      const endMs = m256 ?? m32 ?? m5 ?? m1;
      const parts = endMs === undefined ? [] : [m1 === undefined
        ? fmtMultiMs(endMs) : `${fmtMultiMs(m1)} → ${fmtMultiMs(endMs)}`];
      if (tps !== undefined && tps > 0) parts.push(`<tspan fill="#1a7f37">${tps.toFixed(0)} turns/s</tspan>`);
      if (p95 !== undefined && p95 > 0) parts.push(`P95 ${fmtMultiMs(p95)}`);
      svg.push(
        `<text x="${(pMultiX + fullW - 14).toFixed(1)}" y="${(cy + (failures.length ? -3 : 5)).toFixed(1)}" text-anchor="end" class="stat">${parts.join(' <tspan fill="#8c959f">·</tspan> ')}</text>`,
      );
      if (failures.length) svg.push(
        `<text x="${(pMultiX + fullW - 14).toFixed(1)}" y="${(cy + 12).toFixed(1)}" text-anchor="end" class="tick" style="fill:#cf222e">${escapeHtml(caseFailureNotices(failures))}</text>`,
      );
    });
  }

  if (hasWeb && watchWeb) {
    svg.push(watchExperiencePanel(webRows, p4X, p4Y, fullW));
  }

  if (hasWeb && !watchWeb) {
    const plotX = p4X + fullNameW;
    const defaultStatX = p4X + fullW - 14;
    const offStatX = pairedWeb ? defaultStatX - 88 : defaultStatX;
    const plotEnd = (pairedWeb ? offStatX : defaultStatX) - 76;
    const yTop = p4Y + fullPanelHeaderH + 4;
    const yBot = p4Y + fullPanelHeaderH + webRows.length * fullRowH + 4;
    const updateTime = (result: CompareImplementationResult, scale: CompareScale) => {
      const median = findCase(result, scale)?.metrics?.slowestUpdateMs;
      return result.status === "ok" && median !== undefined && Number.isFinite(median) && median > 0
        ? median
        : undefined;
    };
    const rows = webRows.map(result => ({
      result,
      defaultMs: updateTime(result, "stream-reply-visible"),
      offMs: updateTime(result, "stream-reply-visible-unsmoothed"),
    })).sort((a, b) => (a.defaultMs ?? Infinity) - (b.defaultMs ?? Infinity) ||
      a.result.id.localeCompare(b.result.id));
    const values = rows.flatMap(({ defaultMs, offMs }) => [defaultMs, offMs]).filter(value => value !== undefined);
    const minPower = Math.floor(Math.log10(Math.min(10, ...values)));
    const maxPower = Math.ceil(Math.log10(Math.max(100, ...values)));
    const xAt = (value: number) => plotX + (Math.log10(value) - minPower) / (maxPower - minPower) * (plotEnd - plotX);
    const tickFactors = maxPower - minPower <= 3 ? [1, 2, 5] : [1];
    const ticks = Array.from({ length: maxPower - minPower }, (_, index) =>
      tickFactors.map(factor => factor * 10 ** (minPower + index)),
    ).flat();
    ticks.push(10 ** maxPower);

    svg.push('<g aria-label="共同对数坐标轴">');
    for (const tick of ticks) {
      const x = xAt(tick);
      svg.push(`<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${yTop}" y2="${yBot}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`);
      txt(x, yBot + 15, String(Number(tick.toPrecision(3))) + (tick >= 1000 ? "" : "ms"), "tick", "middle");
    }
    svg.push("</g>");

    rows.forEach(({ result, defaultMs, offMs }, index) => {
      const focused = result.id === "harness";
      const topY = p4Y + fullPanelHeaderH + 6 + index * fullRowH;
      const cy = topY + fullRowH / 2 - 1;
      svg.push(`<g aria-label="${escapeHtml(result.id)}">`);
      if (focused) rect(p4X + 4, topY - 2, fullW - 8, fullRowH - 2, "#eff6ff", 'rx="4"');
      txt(p4X + 14, cy + 5, result.id, focused ? "row-name-focus" : "row-name");
      const defaultX = defaultMs === undefined ? undefined : xAt(defaultMs);
      const offX = offMs === undefined ? undefined : xAt(offMs);
      const both = defaultX !== undefined && offX !== undefined;
      const close = both && Math.abs(defaultX - offX) < 3;
      if (both) {
        svg.push(`<line x1="${defaultX.toFixed(1)}" x2="${offX.toFixed(1)}" y1="${cy.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="#8c959f" stroke-width="2.2" stroke-linecap="round"/>`);
      }
      if (defaultX !== undefined) {
        svg.push(`<circle cx="${defaultX.toFixed(1)}" cy="${cy.toFixed(1)}" r="${close ? 6.5 : 4.2}" fill="#0969da"/>`);
      }
      if (offX !== undefined) {
        const radius = close ? 4.2 : 5;
        const strokeAttr = close ? ' stroke="#ffffff" stroke-width="1.2"' : "";
        svg.push(`<polygon points="${offX.toFixed(1)},${(cy - radius).toFixed(1)} ${(offX + radius).toFixed(1)},${cy.toFixed(1)} ${offX.toFixed(1)},${(cy + radius).toFixed(1)} ${(offX - radius).toFixed(1)},${cy.toFixed(1)}" fill="#1a7f37"${strokeAttr}/>`);
      }
      if (result.status === "ok") {
        const defaults = defaultMs === undefined ? "—" : fmtMs(defaultMs);
        const off = offMs === undefined ? "—" : fmtMs(offMs);
        if (pairedWeb) txt(offStatX, cy + 5, off, "stat web-off", "end");
        txt(defaultStatX, cy + 5, defaults, "stat web-default", "end");
      } else {
        statusBadge(result, defaultStatX, cy + 5);
      }
      svg.push("</g>");
    });
  }

  const p5NameW = 140;
  const p5StatW = 180;
  const p5PlotX = p5X + p5NameW;
  const p5PlotW = halfW - p5NameW - p5StatW - 10;
  const p6StatW = 120;
  const p6PlotX = p6X + p5NameW;
  const p6PlotW = halfW - p5NameW - p6StatW - 10;
  const mbCeil =
    Math.ceil(
      Math.max(5, ...openRows.map((r) => (findCase(r, "5000")?.storageBytes ?? 0) / 1024 / 1024)) /
        5,
    ) * 5;
  const rssCeil =
    Math.ceil(Math.max(200, ...openRows.map((r) => findCase(r, "5000")?.peakRssMb ?? 0)) / 200) *
    200;

  for (let f = 0; f <= 4; f++) {
    const gx5 = p5PlotX + (f / 4) * p5PlotW;
    const gx6 = p6PlotX + (f / 4) * p6PlotW;
    const yTop = p5Y + halfPanelHeaderH + 4;
    const yBot = p5Y + halfPanelHeaderH + openRows.length * halfRowH + 4;
    svg.push(
      `<line x1="${gx5.toFixed(1)}" y1="${String(yTop)}" x2="${gx5.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
      `<line x1="${gx6.toFixed(1)}" y1="${String(yTop)}" x2="${gx6.toFixed(1)}" y2="${String(yBot)}" stroke="#eaeef2" stroke-width="1" shape-rendering="crispEdges"/>`,
    );
    txt(gx5, yBot + 14, `${String(Math.round((mbCeil / 4) * f))}M`, "tick", "middle");
    txt(gx6, yBot + 14, `${String(Math.round((rssCeil / 4) * f))}`, "tick", "middle");
  }

  const drawHalfRow = (
    x: number,
    res: CompareImplementationResult,
    idx: number,
    drawContent: (topY: number, cy: number, isH: boolean) => void,
  ) => {
    const isH = res.id === "harness";
    const topY = p5Y + halfPanelHeaderH + 6 + idx * halfRowH;
    if (isH) {
      rect(x + 4, topY - 2, halfW - 8, halfRowH - 2, "#eff6ff", 'rx="4"');
    }
    const cy = topY + halfRowH / 2 - 1;
    txt(x + 12, cy + 4, shortLabel(res.id), isH ? "row-name-focus" : "row-name");
    if (res.status !== "ok") {
      statusBadge(res, x + halfW - 12, cy + 4);
      return;
    }
    drawContent(topY, cy, isH);
  };

  diskRows.forEach((res, idx) => {
    drawHalfRow(p5X, res, idx, (topY, cy, isH) => {
      const bytes = findCase(res, "5000")?.storageBytes ?? 0;
      const mb = bytes / 1024 / 1024;
      rect(
        p5PlotX,
        topY + 8,
        Math.max(3, (mb / mbCeil) * p5PlotW),
        15,
        mb < 1 ? "#1a7f37" : isH ? "#0969da" : "#54aeff",
        'rx="3"',
      );
      txt(
        p5X + halfW - 12,
        cy + 4,
        `${fmtMb(bytes)} · ${storageTag(res)}`,
        mb < 1 ? "stat-good" : "stat",
        "end",
      );
    });
  });

  rssRows.forEach((res, idx) => {
    drawHalfRow(p6X, res, idx, (topY, cy) => {
      const rss0 = findCase(res, "empty")?.peakRssMb ?? 0;
      const rss5k = findCase(res, "5000")?.peakRssMb ?? 0;
      const drss = Math.max(0, rss5k - rss0);
      const w0 = (rss0 / rssCeil) * p6PlotW;
      const wd = (drss / rssCeil) * p6PlotW;
      rect(p6PlotX, topY + 8, Math.max(2, w0), 15, "#afb8c1", 'rx="2"');
      rect(
        p6PlotX + w0,
        topY + 8,
        Math.max(2, wd),
        15,
        drss > 500 ? "#cf222e" : drss <= 10 ? "#1a7f37" : "#8250df",
        'rx="2"',
      );
      txt(
        p6X + halfW - 12,
        cy + 4,
        `${rss5k.toFixed(0)} MB (+${drss.toFixed(0)})`,
        drss > 500 ? "stat-warn" : drss <= 10 ? "stat-good" : "stat",
        "end",
      );
    });
  });

  return wrapSvgDocument(width, totalH, svg.join("\n"));
}

export async function renderMasterOverviewPng(
  reports: MasterOverviewReports,
  outputPath: string,
  webPanelPath?: string,
  historyPanelPath?: string,
): Promise<string> {
  const crops = [];
  if (webPanelPath) crops.push({ selector: "rect[data-web-panel]", outputPath: webPanelPath });
  if (historyPanelPath) crops.push({ selector: "rect[data-history-panel]", outputPath: historyPanelPath });
  return renderHtmlSvgToPng(buildMasterOverviewHtml(reports), 960, outputPath, crops);
}

async function renderHtmlSvgToPng(
  html: string,
  viewportWidth: number,
  outputPath: string,
  crops: readonly { readonly selector: string; readonly outputPath: string }[] = [],
): Promise<string> {
  mkdirSync(dirname(outputPath), { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: viewportWidth, height: 1200 },
      deviceScaleFactor: 2,
    });
    await page.setContent(html, { waitUntil: "load" });
    const box = await page.locator("svg").boundingBox();
    if (!box) throw new Error("Failed to measure rendered SVG bounding box");
    await page.setViewportSize({
      width: Math.ceil(box.width),
      height: Math.ceil(box.height),
    });
    await page.locator("svg").screenshot({ path: outputPath, type: "png" });
    for (const crop of crops) {
      mkdirSync(dirname(crop.outputPath), { recursive: true });
      await page.locator(crop.selector).screenshot({ path: crop.outputPath, type: "png" });
    }
    return outputPath;
  } finally {
    await browser.close();
  }
}
