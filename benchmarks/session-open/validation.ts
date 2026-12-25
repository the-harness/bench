import { assistantTurnText, userTurnText } from "./workload.ts";

const expectedTexts = new Map<number, string>();

export function serializeHistoryPage(items: readonly unknown[], pageIndex: number, turns: number, limit = 30): number {
  const end = turns * 2 - pageIndex * limit;
  const start = Math.max(0, end - limit);
  if (items.length !== end - start) {
    throw new Error(`History page ${pageIndex}: expected ${end - start} messages, got ${items.length}`);
  }
  const strings = new Set<string>();
  const serialized = JSON.stringify(items, (_key, value) => {
    if (typeof value === "string") strings.add(value);
    return value;
  });
  for (let index = start; index < end; index++) {
    let expected = expectedTexts.get(index);
    if (expected === undefined) {
      const text = index % 2 === 0 ? userTurnText(Math.floor(index / 2)) : assistantTurnText(Math.floor(index / 2));
      expected = text;
      expectedTexts.set(index, expected);
    }
    if (!strings.has(expected)) {
      throw new Error(`History page ${pageIndex}: missing or corrupted message ${index}`);
    }
  }
  return serialized.length;
}
