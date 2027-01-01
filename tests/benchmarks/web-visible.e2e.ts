import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { buildCompareChartHtml, buildMasterOverviewHtml, renderMasterOverviewPng } from "../../benchmarks/compare/chart.ts";
import { formatCompareReport } from "../../benchmarks/compare/format.ts";
import type { CompareReport, CompareScale } from "../../benchmarks/compare/types.ts";
import { runSingleSample, runWebStreamBench, startWebHarness } from "../../benchmarks/compare/web/runner.ts";
import { harnessWebConfig } from "../../benchmarks/web-stream-render/web-stream-render.bench.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("disk and RSS plots keep MiniMax names, bars, and physical storage summaries separate", async () => {
  const report: CompareReport = {
    scenario: "session-open", methodologyVersion: 2, createdAt: "2026-12-08T07:06:28Z", commitSha: "331eb444",
    host: { platform: "linux", arch: "x64", cpuModel: "AMD EPYC", cpus: 4, memoryGb: 16, nodeVersion: "26" },
    results: ["minimax-code", "oh-my-pi"].map(id => ({
      id, name: id, runtime: "Node", storage: "SQLite display projection + canonical JSONL", status: "ok" as const,
      cases: (["empty", "240", "5000"] as const).map(scale => ({
        id: scale, scale, measures: "", samples: 1, minMs: 100, medianMs: 100, maxMs: 100,
        peakRssMb: scale === "empty" ? 100 : 200, storageBytes: 12 * 1024 * 1024,
      })),
    })),
  };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const [width, html] of [[860, buildCompareChartHtml(report)], [960, buildMasterOverviewHtml({ sessionOpen: report })]] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await page.setContent(html);
      await page.evaluate(() => document.fonts.ready);
      const rows = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll("svg rect")].map(rect => rect.getBBox())
          .filter(box => box.height === 15 || box.height === 16);
        return [...document.querySelectorAll("svg text")].filter(text => ["minimax-code", "oh-my-pi"].includes(text.textContent ?? "")).flatMap(text => {
          const label = text.getBBox();
          const bars = boxes.filter(box => box.y < label.y + label.height && box.y + box.height > label.y && box.x > label.x);
          const nearby = bars.filter(box => box.x < label.x + 350);
          if (!nearby.length) return [];
          const values = [...document.querySelectorAll("svg text")].filter(item => item !== text && /(?:MB|KB)/.test(item.textContent ?? ""))
            .map(item => ({ box: item.getBBox(), text: item.textContent ?? "" }))
            .filter(item => Math.abs(item.box.y - label.y) < 2 && item.box.x > label.x && item.box.x < label.x + 460);
          const value = values.sort((a, b) => a.box.x - b.box.x)[0];
          return value ? [{ id: text.textContent, labelRight: label.x + label.width, barLeft: Math.min(...nearby.map(box => box.x)),
            barRight: Math.max(...nearby.map(box => box.x + box.width)), valueLeft: value.box.x, value: value.text }] : [];
        });
      });
      assert.equal(rows.length, 4, `disk and RSS rows at ${width}px`);
      for (const row of rows) {
        assert.ok(row.labelRight + 8 < row.barLeft, `name clears bar at ${width}px: ${JSON.stringify(row)}`);
        assert.ok(row.barRight + 8 < row.valueLeft, `bar clears summary at ${width}px: ${JSON.stringify(row)}`);
      }
      assert.ok(rows.some(row => row.value.includes("SQLite+JSONL")));
    }
  } finally {
    await browser.close();
  }
});

test("the overview keeps long Web and multi-session measurements clear of their summaries", async () => {
  const open: CompareReport = {
    scenario: "session-open", methodologyVersion: 2, createdAt: "2026-12-08T07:06:28Z", commitSha: "331eb444",
    host: { platform: "linux", arch: "x64", cpuModel: "AMD EPYC", cpus: 4, memoryGb: 16, nodeVersion: "26" },
    results: [],
  };
  const measurement = (scale: CompareScale, medianMs: number) => ({
    id: scale, scale, measures: "", samples: 1, minMs: medianMs, medianMs, maxMs: medianMs, peakRssMb: 100,
  });
  const t3: CompareReport = {
    ...open, scenario: "multi-session", methodologyVersion: 4,
    results: [{
      id: "t3code", name: "t3code", runtime: "Node", storage: "SQLite", status: "ok",
      cases: [
        measurement("multi-1", 1306),
        { ...measurement("multi-256", 174_138), metrics: { turnsPerSec: 4, stepP95Ms: 53_023 } },
      ],
    }],
  };
  const kimi: CompareReport = {
    ...open, scenario: "web-stream-render", methodologyVersion: 3,
    results: [{
      id: "kimi-code", name: "kimi-code", runtime: "Vue3", storage: "JSONL", status: "ok",
      cases: [{
        ...measurement("stream-reply-visible", 965),
        metrics: { firstVisibleMs: 268, slowestUpdateMs: 965, tailLatencyMs: 111, overBudgetFrames: 1, maxFrameGapMs: 33 },
      }],
    }],
  };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 1200 } });
    await page.setContent(buildMasterOverviewHtml({ sessionOpen: open, multiSession: t3, webStreamRender: kimi }));
    const multiMark = await page.locator('polygon[fill="#cf222e"]').boundingBox();
    const multiLabel = await page.locator("text.stat").filter({ hasText: "P95" }).boundingBox();
    assert.ok(multiMark && multiLabel);
    assert.ok(multiMark.x + multiMark.width + 4 <= multiLabel.x, "P95 overlaps the plot");

    const kimiRow = page.locator('g[aria-label="kimi-code"]');
    assert.ok(await kimiRow.getByText("965 ms", { exact: true }).isVisible());
    assert.equal(await kimiRow.locator("circle").count(), 1);
    assert.equal(await kimiRow.locator("line").count(), 0);
    const offMeasurement = {
      ...measurement("stream-reply-visible-unsmoothed", 60),
      metrics: { firstVisibleMs: 42, slowestUpdateMs: 60, tailLatencyMs: 18, overBudgetFrames: 0, maxFrameGapMs: 17 },
    };
    const kimiResult = kimi.results[0]!;
    const paired: CompareReport = {
      ...kimi,
      methodologyVersion: 4,
      results: [
        { ...kimiResult, cases: [...kimiResult.cases, offMeasurement] },
        {
          ...kimiResult, id: "opencode", name: "opencode",
          cases: [{ ...offMeasurement, scale: "stream-reply-visible" }, offMeasurement],
        },
      ],
    };
    await page.setContent(buildMasterOverviewHtml({ sessionOpen: open, multiSession: t3, webStreamRender: paired }));
    assert.deepEqual(await page.locator('g[aria-label="kimi-code"], g[aria-label="opencode"]')
      .evaluateAll(rows => rows.map(row => row.getAttribute("aria-label"))), ["opencode", "kimi-code"]);
    const defaults = kimiRow.locator('circle[fill="#0969da"]');
    const off = kimiRow.locator('polygon[fill="#1a7f37"]');
    const connector = kimiRow.locator("line");
    assert.equal(await connector.getAttribute("x1"), await defaults.getAttribute("cx"));
    const [offX, offY] = await off.evaluate(element => {
      const points = (element as SVGPolygonElement).points;
      return [points.getItem(0).x, points.getItem(1).y];
    });
    assert.ok(Math.abs(Number(await connector.getAttribute("x2")) - offX) < 0.01);
    assert.equal(await connector.getAttribute("y1"), await defaults.getAttribute("cy"));
    assert.equal(Number(await connector.getAttribute("y2")), offY);
    assert.equal(await connector.getAttribute("y1"), await connector.getAttribute("y2"));

    const defaultPoint = await defaults.boundingBox();
    const offPoint = await off.boundingBox();
    const defaultValue = await kimiRow.getByText("965 ms", { exact: true }).boundingBox();
    const offValue = await kimiRow.getByText("60.0 ms", { exact: true }).boundingBox();
    assert.ok(defaultPoint && offPoint && defaultValue && offValue);
    assert.ok(defaultPoint.x > offPoint.x, "The larger value should appear further right");
    assert.ok(defaultPoint.x + defaultPoint.width + 4 <= defaultValue.x, "The summary overlaps the plot");
    const [leftValue, rightValue] = [defaultValue, offValue].sort((a, b) => a.x - b.x);
    assert.ok(leftValue!.x + leftValue!.width + 4 <= rightValue!.x, "The values overlap");

    const equalRow = page.locator('g[aria-label="opencode"]');
    const equalDefault = await equalRow.locator('circle[fill="#0969da"]').boundingBox();
    const equalOff = await equalRow.locator('polygon[fill="#1a7f37"]').boundingBox();
    assert.ok(equalDefault && equalOff);
    assert.ok(Math.abs(equalDefault.x + equalDefault.width / 2 - (equalOff.x + equalOff.width / 2)) < 0.01);
    assert.ok(Math.abs(equalDefault.y + equalDefault.height / 2 - (equalOff.y + equalOff.height / 2)) < 0.01);
    assert.equal(await equalRow.locator('circle[fill="#0969da"]').getAttribute("r"), "6.5");
    const axis = page.locator('g[aria-label="共同对数坐标轴"]');
    assert.equal(await axis.count(), 1);
    const firstTick = axis.getByText("10ms", { exact: true });
    assert.ok(await firstTick.isVisible());
    const watched: CompareReport = {
      ...kimi,
      methodologyVersion: 5,
      results: [{
        ...kimiResult,
        cases: [
          { ...measurement("stream-reply-text", 800), metrics: { firstReadableMs: 71, watchPauseMs: 142, tailReadableMs: 35 } },
          { ...measurement("stream-reply-visible", 1500), metrics: { firstReadableMs: 102, watchPauseMs: 281, tailReadableMs: 58 } },
          offMeasurement,
        ],
      }, {
        ...kimiResult, id: "opencode",
        cases: [
          { ...measurement("stream-reply-text", 800), metrics: { firstReadableMs: 71, watchPauseMs: 156, tailReadableMs: 0 } },
          { ...measurement("stream-reply-visible", 1500), metrics: { firstReadableMs: 90, watchPauseMs: 120, tailReadableMs: 70 } },
        ],
      }],
    };
    await page.setContent(buildMasterOverviewHtml({ sessionOpen: open, webStreamRender: watched }));
    const watchFigure = page.locator('[data-figure="watch-experience-v5"]');
    assert.equal(await watchFigure.count(), 1);
    const watchRows = watchFigure.locator("[data-watch-product]");
    assert.deepEqual(await watchRows.evaluateAll(rows => rows.map(row => row.getAttribute("data-watch-product"))),
      ["opencode", "kimi-code"]);
    assert.ok(await watchFigure.getByText("281 ms", { exact: true }).isVisible());
    for (const diagnostic of ["142 ms", "60.0 ms"]) {
      assert.equal(await watchFigure.getByText(diagnostic, { exact: true }).count(), 0);
    }
    for (const row of await watchRows.all()) {
      const connector = row.locator("[data-watch-line]");
      assert.equal(await connector.count(), 1);
      assert.equal(await connector.getAttribute("y1"), await connector.getAttribute("y2"));
      assert.deepEqual((await row.locator("[data-watch-metric]").evaluateAll(points => points
        .map(point => point.getAttribute("data-watch-metric")))).sort(),
        ["firstReadableMs", "tailReadableMs", "watchPauseMs"]);
      const geometry = await row.evaluate(group => {
        const line = group.querySelector<SVGLineElement>("[data-watch-line]")!;
        const points = Array.from(group.querySelectorAll<SVGGraphicsElement>("[data-watch-metric]"), mark => {
          const box = mark.getBBox();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2, right: box.x + box.width };
        });
        const values = Array.from(group.querySelectorAll<SVGTextElement>("[data-watch-value]"), value => value.getBBox().x);
        return { points, values, left: line.x1.baseVal.value, right: line.x2.baseVal.value, y: line.y1.baseVal.value };
      });
      assert.ok(geometry.points.every(point => Math.abs(point.y - geometry.y) < 0.01), "Each marker sits on the same line");
      assert.ok(Math.abs(Math.min(...geometry.points.map(point => point.x)) - geometry.left) < 0.01);
      assert.ok(Math.abs(Math.max(...geometry.points.map(point => point.x)) - geometry.right) < 0.01);
      assert.ok(Math.max(...geometry.points.map(point => point.right)) + 8 < Math.min(...geometry.values));

    }
    const [main, details] = formatCompareReport(open, { otherScenarios: [watched] }).split("<details>");
    assert.doesNotMatch(main!, /图 5 展示|回放采用相同的合成输入/);
    assert.doesNotMatch(main!, /stream-reply-visible-unsmoothed/);
    assert.ok(details?.includes("stream-reply-visible-unsmoothed"));

  } finally {
    await browser.close();
  }

  const history: CompareReport = {
    ...open, scenario: "history-page", methodologyVersion: 6,
    results: [{
      ...kimi.results[0]!,
      cases: [
        { ...measurement("history-latest", 10_000), metrics: { navigationMs: 0 } },
        { ...measurement("history-back-2500", 10_023), metrics: { navigationMs: 23 } },
      ],
    }],
  };
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "compare-figures-e2e-"));
  try {
    const overview = join(directory, "overview.png");
    const historyPanel = join(directory, "history.png");
    const webPanel = join(directory, "web.png");
    await renderMasterOverviewPng({ sessionOpen: open, historyPage: history, webStreamRender: kimi },
      overview, webPanel, historyPanel);
    const pngHeight = (file: string) => readFileSync(file).readUInt32BE(20);
    assert.ok(pngHeight(historyPanel) > 0 && pngHeight(historyPanel) < pngHeight(overview));
    assert.ok(pngHeight(webPanel) > 0 && pngHeight(webPanel) < pngHeight(overview));
    const chartUrl = "https://bench.example.invalid/overview.png";
    const trendChartUrl = "https://bench.example.invalid/trend.png";
    const rawDataUrl = "https://bench.example.invalid/compare.json";
    const body = formatCompareReport(open, {
      otherScenarios: [history, kimi],
      chartUrl,
      trendChartUrl,
      rawDataUrl,
    });
    assert.ok(body.includes(`<img src="${chartUrl}"`));
    assert.ok(body.includes(`<img src="${trendChartUrl}"`));
    assert.ok(body.includes(`](${rawDataUrl})`));
    assert.ok(body.includes("<details>\n<summary>原始采样数据</summary>"));
    assert.match(body, /\| kimi-code \| `history-back-2500` \|/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the production Harness transcript replays both workloads and the smoothing diagnostic", async () => {
  const measurements = await runWebStreamBench(harnessWebConfig(), { samplesOverride: 1 });
  assert.deepEqual(measurements.map(({ scale }) => scale), [
    "stream-reply-text",
    "stream-reply-visible",
    "stream-reply-visible-unsmoothed",
  ]);
  for (const measurement of measurements) {
    assert.equal(measurement.samples, 1);
    assert.equal(measurement.metricSamples?.length, 1);
    assert.ok(measurement.metrics?.firstReadableMs !== undefined);
    assert.ok(measurement.metrics.tailReadableMs! >= 0);
    assert.ok(measurement.metrics.watchPauseMs! >= 0);
    assert.ok(measurement.metrics.watchProgressCount! >= 2);
  }
});

test("the smoothing-off build rejects a native setting that was not loaded", async () => {
  await assert.rejects(() => startWebHarness({
    id: "missing-motion-edit",
    appRoot: root,
    fsAllowRoots: [root],
    entryExt: ".ts",
    entrySource: 'document.getElementById("app")!.textContent = "ready";',
    smoothingOff: {
      note: "Test the native source guard",
      edits: [{ path: fileURLToPath(import.meta.url), from: "unused", to: "edited" }],
    },
  }, "off"), /Smoothing settings were not loaded/);
});

test("a split reply checkpoint is counted only after scrolling it into view", async () => {
  const harness = await startWebHarness({
    id: "visible-checkpoint-test",
    appRoot: root,
    fsAllowRoots: [root],
    entryExt: ".ts",
    entrySource: `
import { measureStreamRender } from "/__bench_measure__.ts";
const app = document.getElementById("app");
app.innerHTML = '<div id="viewport" style="height:300px;overflow:auto;background:white"><div style="height:500px"></div><article style="white-space:pre-wrap"></article></div>';
const viewport = document.getElementById("viewport");
const reply = viewport.querySelector("article");
let following = false;
window.__benchStream = {
  ready: true,
  runStream(chunks, toolOutput, sentinel) {
    return measureStreamRender({
      containerSelector: "#viewport", chunks, toolOutput, sentinel,
      onStart() {},
      onChunk(chunk) {
        if (chunk.type !== "text_delta") return;
        const first = reply.childNodes.length === 0;
        for (const piece of chunk.delta.split(/(?<=\\s)/)) {
          const text = document.createElement("span");
          text.textContent = piece;
          reply.append(text);
        }
        if (first) setTimeout(() => {
          following = true;
          viewport.scrollTop = viewport.scrollHeight;
        }, 100);
        if (following) viewport.scrollTop = viewport.scrollHeight;
      },
      onFinish() {},
    });
  },
};
`,
  });
  try {
    const metrics = await runSingleSample(harness, "#viewport");
    assert.ok(metrics.firstVisibleMs >= 90, `Clipped reply was counted at ${metrics.firstVisibleMs} ms`);
    assert.ok(metrics.tailLatencyMs > 0);
  } finally {
    await harness.close();
  }
});

test("the watching metric distinguishes a renderer pause from startup and a model gap", async () => {
  const harness = await startWebHarness({
    id: "watch-pause-test",
    appRoot: root,
    fsAllowRoots: [root],
    entryExt: ".ts",
    entrySource: `
import { measureStreamRender } from "/__bench_measure__.ts";
const app = document.getElementById("app");
const stalled = new URL(location.href).searchParams.has("stall");
window.__benchStream = {
  ready: true,
  runStream(chunks, toolOutput, sentinel) {
    return measureStreamRender({
      containerSelector: "#app",
      chunks,
      toolOutput,
      sentinel,
      onStart() {},
      onChunk(chunk) {
        if (chunk.type !== "text_delta") return;
        const part = document.createElement("span");
        part.textContent = chunk.delta;
        if (chunk.firstWords) {
          part.style.opacity = "0.15";
          app.append(part);
          setTimeout(() => { part.style.opacity = "1"; }, 145);
        } else if (stalled && chunk.watch === "arrived word") {
          setTimeout(() => app.append(part), 150);
        } else if (stalled && chunk.checkpoint === sentinel) {
          setTimeout(() => app.append(part), 320);
        } else {
          app.append(part);
        }
      },
      onFinish() {},
    });
  },
};
`,
  });
  const workload = {
    chunks: [
      { type: "text_delta", delta: "First words. ", firstWords: "First words.", watch: "First words.", delayAfterMs: 375 },
      { type: "text_delta", delta: "An arrived word. ", watch: "arrived word", delayAfterMs: 275 },
      { type: "text_delta", delta: "End of reply.", checkpoint: "End of reply.", watch: "End of reply.", delayAfterMs: 30 },
    ],
    toolOutput: "",
    sentinel: "End of reply.",
  } as const;
  try {
    const regular = await runSingleSample(harness, "#app", workload);
    const stalled = await runSingleSample({ ...harness, url: harness.url + "?stall" }, "#app", workload);
    assert.ok(regular.firstReadableMs >= 125, "Faint text was counted as readable");
    assert.ok(stalled.firstReadableMs >= 125);
    assert.ok(regular.watchPauseMs < 110, `Startup or a model gap was counted as a pause: ${regular.watchPauseMs}`);
    assert.ok(stalled.watchPauseMs >= 130, `The pause with delivered text was missed: ${stalled.watchPauseMs}`);
    assert.ok(stalled.watchPauseMs < 240, `The model gap or final text delay was added to the render pause: ${stalled.watchPauseMs}`);
    assert.ok(regular.tailReadableMs < 100);
    assert.ok(stalled.tailReadableMs >= 295, "The delayed final text was omitted from the tail");
    assert.equal(regular.watchProgressCount, 3);
    assert.equal(stalled.watchProgressCount, 3);
  } finally {
    await harness.close();
  }
});
