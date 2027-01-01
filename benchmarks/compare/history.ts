import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { METHODOLOGY_VERSION } from "./types.ts";
import type {
  CompareReport,
  HarnessHistoryEntry,
  HarnessHistoryFile,
} from "./types.ts";

const MAX_HISTORY_ENTRIES = 30;

export function extractHarnessHistoryEntry(
  report: CompareReport,
  committedAt: string,
): HarnessHistoryEntry | undefined {
  if (report.methodologyVersion !== METHODOLOGY_VERSION) return undefined;
  const harness = report.results.find((item) => item.id === "harness" && item.status === "ok");
  if (!harness) return undefined;
  const byScale = new Map(harness.cases.map((c) => [c.scale, c]));
  const c0 = byScale.get("empty");
  const c240 = byScale.get("240");
  const c5k = byScale.get("5000");
  if (!c0 || !c240 || !c5k) return undefined;
  const deltaRssMb =
    c5k.rssDeltaMb !== undefined && c0.rssDeltaMb !== undefined
      ? Math.max(0, c5k.rssDeltaMb - c0.rssDeltaMb)
      : Math.max(0, c5k.peakRssMb - c0.peakRssMb);
  return {
    methodologyVersion: report.methodologyVersion,
    commitSha: report.commitSha,
    committedAt,
    emptyMs: c0.medianMs,
    turn240Ms: c240.medianMs,
    turn5000Ms: c5k.medianMs,
    scalingRatio: c240.medianMs > 0 ? c5k.medianMs / c240.medianMs : 0,
    emptyRssMb: c0.peakRssMb,
    turn5000RssMb: c5k.peakRssMb,
    deltaRssMb,
  };
}

export function readHistoryFile(path: string): HarnessHistoryEntry[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<HarnessHistoryFile>;
  return Array.isArray(parsed.entries)
    ? parsed.entries.filter((entry) => entry.methodologyVersion === METHODOLOGY_VERSION)
    : [];
}

export function upsertHistoryEntry(
  entries: readonly HarnessHistoryEntry[],
  next: HarnessHistoryEntry,
): HarnessHistoryEntry[] {
  const bySha = new Map(entries.map((entry) => [entry.commitSha, entry]));
  bySha.set(next.commitSha, next);
  return [...bySha.values()]
    .sort((a, b) => Date.parse(a.committedAt) - Date.parse(b.committedAt))
    .slice(-MAX_HISTORY_ENTRIES);
}

export function writeHistoryFile(path: string, entries: readonly HarnessHistoryEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload: HarnessHistoryFile = { entries };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
}
