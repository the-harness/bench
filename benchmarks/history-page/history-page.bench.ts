import { fileURLToPath } from "node:url";
import { HISTORY_NAVIGATION_CASES, measureHistoryNavigation } from "./navigation.ts";
import { defineBench, main, type BenchCase } from "../support/bench.ts";
import { createHarnessModules } from "../../tests/helpers/harness-modules.ts";
import {
  assistantTurnText,
  LARGE_TURNS,
  SESSION_ID,
  userTurnText,
} from "../session-open/workload.ts";

type DiModule = typeof import("../../packages/di/src/index.ts");
type LinkedTreeModule = typeof import("../../packages/linked-tree/src/index.ts");
type SqliteModule = typeof import("../../packages/sqlite/src/index.ts");
type ContextModule = typeof import("../../packages/context/src/index.ts");
type LlmModule = typeof import("../../packages/llm/src/index.ts");
type ChatTranscriptModule = typeof import("../../packages/chat-transcript/src/index.ts");

const harness = await createHarnessModules({
  aliases: [{
    find: /^@harness\/chat-session\/types$/,
    replacement: fileURLToPath(new URL("../../packages/chat-session/src/types.ts", import.meta.url)),
  }],
});
const [di, linkedTree, sqlite, contextModule, llm, chat] = await Promise.all([
  harness.load<DiModule>("/packages/di/src/index.ts"),
  harness.load<LinkedTreeModule>("/packages/linked-tree/src/index.ts"),
  harness.load<SqliteModule>("/packages/sqlite/src/index.ts"),
  harness.load<ContextModule>("/packages/context/src/index.ts"),
  harness.load<LlmModule>("/packages/llm/src/index.ts"),
  harness.load<ChatTranscriptModule>("/packages/chat-transcript/src/index.ts"),
]);

async function openSession(path: string) {
  const scope = di.Scope.createRoot({ id: SESSION_ID });
  scope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path }),
    linkedTree.LinkedTree,
    contextModule.Context,
  ]);
  await scope.ready();
  // Bind the persisted context to the production history method without activating a model.
  const session = Object.create(chat.ChatTranscriptService.prototype, {
    sessions: { value: { sessions: new Map([[SESSION_ID, { draft: false }]]) } },
    context: { value: scope.get(contextModule.Context) },
    scope: { value: scope },
    sessionId: { value: SESSION_ID },
  }) as InstanceType<ChatTranscriptModule["ChatTranscriptService"]>;
  return { session, close: () => scope.dispose() };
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

async function* historyPages(path: string) {
  const { session, close } = await openSession(path);
  try {
    let before: number | undefined;
    while (true) {
      const { entries, nextBefore, hasMore } = await session.loadMessages(
        before === undefined ? undefined : { before },
      );
      yield entries.map(({ message: raw }) => {
        const message = llm.Message.deserialize(raw);
        if (!(message instanceof llm.UserMessage || message instanceof llm.AssistantMessage)) {
          throw new Error("History fixture contains an unexpected message variant");
        }
        return {
          role: message instanceof llm.UserMessage ? "user" as const : "assistant" as const,
          text: llm.extractText(message.content),
        };
      });
      if (!hasMore || nextBefore === null) return;
      if (before !== undefined && nextBefore >= before) throw new Error("History cursor did not advance");
      before = nextBefore;
    }
  } finally {
    close();
  }
}

const cases: readonly BenchCase[] = HISTORY_NAVIGATION_CASES.map((item) => ({
  id: item.id,
  measures: `${item.measures}（ChatTranscriptService 默认历史窗口）`,
  samples: item.samples,
  captureMetricSamples: true,
  async run(path) {
    const result = await measureHistoryNavigation(item.turnsBack, () => historyPages(path));
    return { durationMs: result.durationMs, ...result.metrics };
  },
}));

const definition = defineBench({
  seed: async (path) => {
    await seedTurns(path, LARGE_TURNS);
  },
  cases,
});

void main(import.meta.url, definition, () => harness.close());
