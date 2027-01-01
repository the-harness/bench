import type { BenchStreamChunk, BenchTextDeltaChunk } from "../compare/web/measure.ts";

export const WEB_STREAM_METHODOLOGY_VERSION = 5;
export const FINAL_SENTINEL = "Old links still open.";
export const TOOL_OUTPUT = "SELECT id, created_at FROM notes ORDER BY created_at DESC, id DESC LIMIT 30;";

export interface WebStreamWorkload {
  readonly chunks: readonly BenchStreamChunk[];
  readonly toolOutput: string;
  readonly sentinel: string;
}

const reply = [
  ["The cursor needs both fields.", " The query sorts rows by timestamp and ID, so a cursor that stores just the timestamp cannot locate a row inside a tie.\n\n"],
  ["Compare the same pair.", "\n\n```sql\nWHERE created_at < :time\n   OR (created_at = :time AND id < :id)\nORDER BY created_at DESC, id DESC\nLIMIT 30\n```\n\n"],
  ["Keep the legacy decoder.", " New links carry an ID. A timestamp-only link still uses its old time boundary, and its next page returns the new cursor format.\n\n"],
  ["Add a boundary test.", "\n\n```ts\nconst first = await notes.list({ limit: 30 });\nconst second = await notes.list({ before: first.next });\nexpect(second.items[0]?.id).toBe(boundaryRow.id);\n```\n\n"],
  ["Check both requests.", " Two records share the boundary timestamp, and the second page starts with the other record. Also verify that no ID appears twice.\n\n"],
  [FINAL_SENTINEL, ""],
] as const;

const wordGroupSizes = [2, 3, 2, 4] as const;
const textGapsMs = [24, 66, 38, 86, 31, 48] as const;

function prose(text: string): BenchTextDeltaChunk[] {
  const words = text.match(/\s*\S+\s*/g) ?? [];
  const chunks: BenchTextDeltaChunk[] = [];
  for (let index = 0; index < words.length;) {
    const offset = chunks.length;
    const end = index + wordGroupSizes[offset % wordGroupSizes.length]!;
    const delta = words.slice(index, end).join("");
    const watch = words.slice(Math.max(0, Math.min(end, words.length) - 2), end).join("").trim();
    chunks.push({ type: "text_delta", delta, watch, delayAfterMs: textGapsMs[offset % textGapsMs.length] });
    index = end;
  }
  return chunks;
}

function code(text: string): BenchTextDeltaChunk[] {
  return Array.from({ length: Math.ceil(text.length / 14) }, (_, index) => ({
    type: "text_delta",
    delta: text.slice(index * 14, (index + 1) * 14),
    delayAfterMs: textGapsMs[index % textGapsMs.length],
  }));
}

const codeChunks: readonly BenchStreamChunk[] = [
  { type: "thinking_delta", delta: "Check how the repository builds the cursor." },
  { type: "thinking_delta", delta: " Then compare it with the query's sort keys." },
  { type: "tool_call_start", id: "bench-read", name: "read" },
  { type: "tool_call_delta", id: "bench-read", delta: '{"path":' },
  { type: "tool_call_delta", id: "bench-read", delta: '"src/notes/repository.ts"}' },
  {
    type: "tool_call_end",
    id: "bench-read",
    name: "read",
    arguments: '{"path":"src/notes/repository.ts"}',
  },
  ...reply.flatMap(([checkpoint, rest], index): BenchTextDeltaChunk[] => [
    {
      type: "text_delta",
      delta: checkpoint,
      checkpoint,
      watch: index === 0 ? "The cursor" : checkpoint,
      delayAfterMs: index === 2 ? 170 : 40,
      ...(index === 0 ? { firstWords: "The cursor" } : {}),
    },
    ...(rest.startsWith("\n\n```") ? code(rest) : prose(rest)),
  ]),
];

const proseSentinel = "That keeps existing links valid.";
const proseChunks: readonly BenchTextDeltaChunk[] = [
  { type: "text_delta", delta: "Start with the existing links.", watch: "Start with", firstWords: "Start with", delayAfterMs: 54 },
  ...prose(" Decode the old timestamp first, then carry the row ID only when a new link supplies it. The ordering stays stable when many notes share a time.\n\n"),
  { type: "text_delta", delta: "For the rollout,", watch: "the rollout,", delayAfterMs: 330 },
  ...prose(" write the new format after each successful read. Save examples of both link formats in the regression test. "),
  { type: "text_delta", delta: proseSentinel, watch: proseSentinel, checkpoint: proseSentinel, delayAfterMs: 36 },
];

export const CODE_REPLY: WebStreamWorkload = { chunks: codeChunks, toolOutput: TOOL_OUTPUT, sentinel: FINAL_SENTINEL };
export const PROSE_REPLY: WebStreamWorkload = { chunks: proseChunks, toolOutput: "", sentinel: proseSentinel };
