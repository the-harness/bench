import { serializeHistoryPage } from "./validation.ts";
import { defineBench, main, type BenchCase } from "../support/bench.ts";
import { createHarnessModules } from "../../tests/helpers/harness-modules.ts";
import { assistantTurnText, LARGE_TURNS, SESSION_ID, TURNS, userTurnText } from "./workload.ts";

type DiModule = typeof import("../../packages/di/src/index.ts");
type LinkedTreeModule = typeof import("../../packages/linked-tree/src/index.ts");
type SqliteModule = typeof import("../../packages/sqlite/src/index.ts");
type ContextModule = typeof import("../../packages/context/src/index.ts");
type LlmModule = typeof import("../../packages/llm/src/index.ts");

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
    close: () => {
      scope.dispose();
    },
  };
}

async function readPage(context: InstanceType<ContextModule["Context"]>, limit: number) {
  const messages: InstanceType<LlmModule["Message"]>[] = [];
  for await (const entry of context.readBackward()) {
    messages.push(entry.message);
    if (messages.length >= limit) break;
  }
  return messages.reverse().map((message) => llm.Message.serialize(message));
}

async function seedTurns(path: string, turns: number): Promise<void> {
  const scope = di.Scope.createRoot({ id: SESSION_ID });
  scope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path }),
    linkedTree.LinkedTree,
    contextModule.Context,
  ]);
  await scope.ready();
  const context = scope.get(contextModule.Context);
  for (let index = 0; index < turns; index++) {
    context.commit([
      llm.UserMessage.create({
        content: [llm.TextBlock.create({ text: userTurnText(index) })],
      }),
      llm.AssistantMessage.create({
        provider: "bench",
        model: "bench",
        content: [llm.TextBlock.create({ text: assistantTurnText(index) })],
      }),
    ]);
  }
  await scope.get(sqlite.SqliteService).flush();
  scope.dispose();
}

function openCase(
  id: string,
  turns: number,
  measures: string,
  samples: number,
  page?: number,
): BenchCase {
  return {
    id,
    measures,
    samples,
    async run(path) {
      const start = performance.now();
      const session = await openSession(`${path}-${String(turns)}`);
      try {
        const messages = await readPage(session.context, page ?? 30);
        serializeHistoryPage(messages, 0, turns, page === Number.POSITIVE_INFINITY ? turns * 2 : 30);
        return { durationMs: performance.now() - start, messages: messages.length };
      } finally {
        session.close();
      }
    },
  };
}

const definition = defineBench({
  seed: async (path) => {
    await seedTurns(`${path}-240`, TURNS);
    await seedTurns(`${path}-5000`, LARGE_TURNS);
    await seedTurns(`${path}-0`, 0);
  },
  cases: [
    openCase("open-empty-session", 0, "恢复空会话并序列化空 transcript", 10),
    openCase("open-240-turn", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
    openCase("open-5000-batch", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),

    openCase(
      "read-240-turn",
      TURNS,
      "冷打开 240 轮会话并回溯读完全部消息",
      10,
      Number.POSITIVE_INFINITY,
    ),
    openCase(
      "read-5000-batch",
      LARGE_TURNS,
      "冷打开 5,000 batch 会话并回溯读完全部消息",
      5,
      Number.POSITIVE_INFINITY,
    ),
  ],
});

void main(import.meta.url, definition, () => harness.close());
