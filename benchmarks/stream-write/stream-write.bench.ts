import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineBench, main } from "../support/bench.ts";
import { createHarnessModules } from "../../tests/helpers/harness-modules.ts";

type DiModule = typeof import("../../packages/di/src/index.ts");
type LinkedTreeModule = typeof import("../../packages/linked-tree/src/index.ts");
type SqliteModule = typeof import("../../packages/sqlite/src/index.ts");
type ContextModule = typeof import("../../packages/context/src/index.ts");
type LlmModule = typeof import("../../packages/llm/src/index.ts");

const SESSION_ID = "bench-stream-write";
const BASELINE_TURNS = 240;
const CHUNK_COUNT = 200;

const harness = await createHarnessModules();
const [di, linkedTree, sqlite, contextModule, llm] = await Promise.all([
  harness.load<DiModule>("/packages/di/src/index.ts"),
  harness.load<LinkedTreeModule>("/packages/linked-tree/src/index.ts"),
  harness.load<SqliteModule>("/packages/sqlite/src/index.ts"),
  harness.load<ContextModule>("/packages/context/src/index.ts"),
  harness.load<LlmModule>("/packages/llm/src/index.ts"),
]);

async function openSession(path: string) {
  const scope = di.Scope.createRoot({ id: SESSION_ID });
  scope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path }),
    linkedTree.LinkedTree,
    contextModule.Context,
  ]);
  await scope.ready();
  return {
    context: scope.get(contextModule.Context),
    sqlite: scope.get(sqlite.SqliteService),
    close: async () => {
      await scope.get(sqlite.SqliteService).close();
      scope.dispose();
    },
  };
}

function fileSize(filePath: string): number {
  return existsSync(filePath) ? statSync(filePath).size : 0;
}

function copySeededDb(src: string, dst: string): void {
  copyFileSync(src, dst);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${src}${suffix}`;
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, `${dst}${suffix}`);
    }
  }
}

function streamDelta(index: number): string {
  return `chunk-${String(index).padStart(3, "0")} streaming token output `;
}

async function seedBaseline(path: string): Promise<void> {
  const session = await openSession(path);
  try {
    for (let index = 0; index < BASELINE_TURNS; index++) {
      session.context.commit([
        llm.UserMessage.create({
          content: [llm.TextBlock.create({ text: `Turn ${String(index)} user prompt.` })],
        }),
        llm.AssistantMessage.create({
          provider: "bench",
          model: "bench",
          content: [
            llm.TextBlock.create({
              text: `Turn ${String(index)} assistant response with representative payload text.`,
            }),
          ],
        }),
      ]);
    }
    await session.sqlite.flush();
  } finally {
    await session.close();
  }
}

const definition = defineBench({
  seed: seedBaseline,
  cases: [
    {
      id: "stream-step-200-chunks",
      measures: "240 轮历史上的持久化诊断：200 次独立事件循环 text-delta commit/amend，完成后 flush（不代表端到端模型响应）",
      samples: 5,
      async run(seededPath) {
        const sampleDir = mkdtempSync(join(tmpdir(), "harness-stream-write-"));
        const samplePath = join(sampleDir, "session.db");
        copySeededDb(seededPath, samplePath);
        const initialBytes = fileSize(samplePath) + fileSize(`${samplePath}-wal`);

        const session = await openSession(samplePath);
        try {
          session.context.commit([
            llm.UserMessage.create({
              content: [llm.TextBlock.create({ text: "Stream step benchmark prompt." })],
            }),
          ]);

          const start = performance.now();
          let streamingMessage: InstanceType<LlmModule["AssistantMessage"]> | undefined;
          for (let i = 0; i < CHUNK_COUNT; i++) {
            const base =
              streamingMessage ??
              llm.AssistantMessage.create({ content: [], provider: "bench", model: "bench" });
            const next = llm.mergeStreamChunk(
              base,
              llm.TextDeltaChunk.create({ index: 0, delta: streamDelta(i) }),
            );
            if (next && next !== streamingMessage) {
              if (streamingMessage === undefined) {
                session.context.pending.push(next);
              } else {
                session.context.pending[session.context.pending.length - 1] = next;
              }
              streamingMessage = next;
            }
            await setImmediate();
          }
          session.context.commit();
          const expectedText = Array.from({ length: CHUNK_COUNT }, (_, i) => streamDelta(i)).join("");
          if (!streamingMessage || llm.extractText(streamingMessage.content) !== expectedText) {
            throw new Error("Streamed message did not retain all deltas");
          }

          await session.sqlite.flush();

          const durationMs = performance.now() - start;
          const walBytes = fileSize(`${samplePath}-wal`);
          const afterBytes = fileSize(samplePath) + walBytes;
          const payloadBytes = Buffer.byteLength(
            JSON.stringify(llm.Message.serialize(streamingMessage)),
          );

          const reopened = await openSession(samplePath);
          try {
            let restored = false;
            for await (const entry of reopened.context.readBackward()) {
              restored = llm.extractText(entry.message.content) === expectedText;
              break;
            }
            if (!restored) {
              throw new Error("Flushed streamed response was not restored completely");
            }
          } finally {
            await reopened.close();
          }
          return {
            durationMs,
            chunks: CHUNK_COUNT,
            dbBytesDelta: afterBytes - initialBytes,
            walBytes,
            payloadBytes,
          };
        } finally {
          await session.close();
          rmSync(sampleDir, { recursive: true, force: true });
        }
      },
    },
  ],
});

void main(import.meta.url, definition, () => harness.close());
