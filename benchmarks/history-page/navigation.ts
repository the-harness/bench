import { assistantTurnText, LARGE_TURNS, userTurnText } from "../session-open/workload.ts";
import { median } from "../support/bench.ts";
import type { CompareCaseMeasurement } from "../compare/types.ts";

export interface HistoryMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export const HISTORY_METHODOLOGY_VERSION = 6;

export const HISTORY_NAVIGATION_CASES = ([
  { id: "history-latest", scale: "history-latest", turnsBack: 0 },
  { id: "history-back-120", scale: "history-back-120", turnsBack: 120 },
  { id: "history-back-1000", scale: "history-back-1000", turnsBack: 1_000 },
  { id: "history-back-2500", scale: "history-back-2500", turnsBack: 2_500 },
  { id: "history-back-4500", scale: "history-back-4500", turnsBack: 4_500 },
] as const).map(test => ({
  ...test,
  samples: 8,
  measures: test.turnsBack === 0 ? "打开会话并载入默认最新一屏历史数据" : `打开会话并回看到 ${test.turnsBack} 轮前`,
} as const));

type ReadHistory = () => AsyncIterable<readonly HistoryMessage[]>;

export async function measureHistoryNavigation(turnsBack: number, read: ReadHistory) {
  if (!Number.isInteger(turnsBack) || turnsBack < 0 || turnsBack >= LARGE_TURNS) {
    throw new Error(`Invalid history navigation target: ${turnsBack}`);
  }
  const pages: (readonly HistoryMessage[])[] = [];
  const needed = (turnsBack + 1) * 2;
  let messages = 0;
  let firstReady: number | undefined;
  let targetReady: number | undefined;
  let initialMessages = 0;
  const start = performance.now();
  for await (const page of read()) {
    const ready = performance.now();
    if (page.length === 0 || messages + page.length > LARGE_TURNS * 2) {
      throw new Error(`Invalid history page ${pages.length + 1}: ${page.length} messages after ${messages}`);
    }
    if (firstReady === undefined) {
      firstReady = ready;
      initialMessages = page.length;
    }
    pages.push(page);
    messages += page.length;
    if (messages >= needed) {
      targetReady = ready;
      break;
    }
  }
  if (firstReady === undefined || targetReady === undefined) {
    throw new Error(`History ended before the turn ${turnsBack} turns back`);
  }

  let ordinal = LARGE_TURNS * 2 - 1;
  for (const page of pages) {
    for (let index = page.length - 1; index >= 0; index--, ordinal--) {
      const message = page[index]!;
      const turn = Math.floor(ordinal / 2);
      const role = ordinal % 2 === 0 ? "user" : "assistant";
      const text = role === "user" ? userTurnText(turn) : assistantTurnText(turn);
      if (message.role !== role || message.text !== text) {
        throw new Error(`Wrong history at turn ${turn + 1} (${role}). Check cursor continuity and message order.`);
      }
    }
  }
  return {
    durationMs: targetReady - start,
    metrics: {
      openMs: firstReady - start,
      navigationMs: targetReady - firstReady,
      initialMessages,
      requests: pages.length,
      messages,
      turnsBack,
    },
  };
}

export function historyNavigationCases(
  read: (basePath: string) => ReturnType<ReadHistory>,
  routeDescription: string,
  storagePath?: (basePath: string) => string,
) {
  return HISTORY_NAVIGATION_CASES.map(test => ({
    ...test,
    captureMetricSamples: true,
    measures: `${test.measures}（${routeDescription}）`,
    storagePath,
    run: (path: string) => measureHistoryNavigation(test.turnsBack, () => read(path)),
  }));
}

export function validateHistoryMeasurement(measurement: CompareCaseMeasurement): void {
  const { scale, metricSamples, metrics } = measurement;
  const target = HISTORY_NAVIGATION_CASES.find(test => test.scale === scale);
  if (!target || !metrics || !metricSamples?.length || metricSamples.length !== measurement.samples) {
    throw new Error(`Missing paired history samples for ${scale}`);
  }
  const needed = (target.turnsBack + 1) * 2;
  for (const [index, sample] of metricSamples.entries()) {
    const { openMs, navigationMs, durationMs, initialMessages, messages, requests, turnsBack } = sample;
    const alreadyLoaded = initialMessages >= needed;
    if (turnsBack !== target.turnsBack ||
      ![initialMessages, messages, requests].every(Number.isSafeInteger) ||
      initialMessages < 1 || messages < needed || messages < initialMessages || messages > LARGE_TURNS * 2 ||
      requests < 1 || (requests === 1) !== alreadyLoaded ||
      ![openMs, navigationMs, durationMs].every(Number.isFinite) ||
      openMs <= 0 || navigationMs < 0 || (navigationMs === 0) !== alreadyLoaded ||
      Math.abs(openMs + navigationMs - durationMs) > 0.000001) {
      throw new Error(`Invalid paired history sample ${index + 1} for ${scale}`);
    }
  }
  const durations = metricSamples.map(sample => sample.durationMs);
  const close = (a: number, b: number) => Math.abs(a - b) <= 0.000001;
  if (!close(measurement.minMs, Math.min(...durations)) ||
    !close(measurement.medianMs, median(durations)) ||
    !close(measurement.maxMs, Math.max(...durations)) ||
    !["openMs", "navigationMs", "initialMessages", "messages", "requests", "turnsBack"].every(key =>
      close(metrics[key]!, median(metricSamples.map(sample => sample[key]!))))) {
    throw new Error(`History summary differs from its samples for ${scale}`);
  }
}
