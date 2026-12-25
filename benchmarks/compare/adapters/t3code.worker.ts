import { historyNavigationCases } from "../../history-page/navigation.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import {
  assistantTurnText,
  LARGE_TURNS,
  SESSION_ID,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const t3Root = process.env.T3CODE_ROOT!;
const serverDir = join(t3Root, "apps", "server");
const require = createRequire(join(serverDir, "package.json"));

const ManagedRuntime = await import(pathToFileURL(require.resolve("effect/ManagedRuntime")).href);
const Effect = await import(pathToFileURL(require.resolve("effect/Effect")).href);
const Layer = await import(pathToFileURL(require.resolve("effect/Layer")).href);
const DateTime = await import(pathToFileURL(require.resolve("effect/DateTime")).href);
const NodeServices = await import(
  pathToFileURL(require.resolve("@effect/platform-node/NodeServices")).href
);
const NodeCrypto = await import(pathToFileURL(require.resolve("@effect/platform-node/NodeCrypto")).href);
const Contracts = await import(pathToFileURL(join(t3Root, "packages/contracts/src/index.ts")).href);
const SqlitePersistence = await import(
  pathToFileURL(join(serverDir, "src/persistence/Sqlite.ts")).href
);
const ProjectionStore = await import(
  pathToFileURL(join(serverDir, "src/orchestration-v2/ProjectionStore.ts")).href
);

const ThreadStream = await import(
  pathToFileURL(join(serverDir, "src/orchestration-v2/ThreadStream.ts")).href
);

const HistoryPaging = await import(
  pathToFileURL(join(serverDir, "src/orchestration-v2/threadHistoryPaging.ts")).href
);

function dbFile(basePath: string, turns: number) {
  return join(`${basePath}-${String(turns)}`, "statev2.sqlite");
}

function makeLayer(path: string) {
  const dbLayer = SqlitePersistence.layerFromPath(path).pipe(Layer.provide(NodeServices.layer));
  return ProjectionStore.layer.pipe(
    Layer.provideMerge(dbLayer),
    Layer.provideMerge(NodeCrypto.layer),
  );
}

async function seedT3Session(basePath: string, turns: number) {
  const path = dbFile(basePath, turns);
  mkdirSync(dirname(path), { recursive: true });
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const threadId = Contracts.ThreadId.make(SESSION_ID);
  const projectId = Contracts.ProjectId.make("bench-project");
  const providerInstanceId = Contracts.ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "bench" };
  const driver = Contracts.ProviderDriverKind.make("codex");

  const program = Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply({
      id: Contracts.EventId.make("event:thread-created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Bench thread",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    for (let index = 0; index < turns; index++) {
      const userId = Contracts.MessageId.make(`user-${String(index)}`);
      const asstId = Contracts.MessageId.make(`asst-${String(index)}`);
      const ordinalBase = index * 2;
      yield* store.apply({
        id: Contracts.EventId.make(`event:msg:u:${String(index)}`),
        type: "message.recorded",
        threadId,
        occurredAt: now,
        payload: {
          id: userId,
          threadId,
          role: "user",
          text: userTurnText(index),
          attachments: [],
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: Contracts.EventId.make(`event:item:u:${String(index)}`),
        type: "turn-item.updated",
        threadId,
        runId: null,
        nodeId: null,
        driver,
        occurredAt: now,
        payload: {
          id: Contracts.TurnItemId.make(`item:u:${String(index)}`),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinalBase,
          status: "completed",
          title: "user",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: userId,
          inputIntent: "turn_start",
          text: userTurnText(index),
          attachments: [],
        },
      });
      yield* store.apply({
        id: Contracts.EventId.make(`event:msg:a:${String(index)}`),
        type: "message.recorded",
        threadId,
        occurredAt: now,
        payload: {
          id: asstId,
          threadId,
          role: "assistant",
          text: assistantTurnText(index),
          attachments: [],
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: Contracts.EventId.make(`event:item:a:${String(index)}`),
        type: "turn-item.updated",
        threadId,
        runId: null,
        nodeId: null,
        driver,
        occurredAt: now,
        payload: {
          id: Contracts.TurnItemId.make(`item:a:${String(index)}`),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinalBase + 1,
          status: "completed",
          title: "assistant",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: asstId,
          text: assistantTurnText(index),
          streaming: false,
        },
      });
    }
  });
  await Effect.runPromise(program.pipe(Effect.provide(makeLayer(path))));
}

async function openT3Session(basePath: string, turns: number, pageLimit = 30) {
  const start = performance.now();
  const path = dbFile(basePath, turns);
  const threadId = Contracts.ThreadId.make(SESSION_ID);
  const program = Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const snapshot = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: pageLimit });
    const messages = snapshot.projection.turnItems.filter((item) =>
      item.type === "user_message" || item.type === "assistant_message",
    );
    serializeHistoryPage(messages.slice(-pageLimit), 0, turns, pageLimit);
    return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
  });
  return await Effect.runPromise(program.pipe(Effect.provide(makeLayer(path))));
}

function openCase(
  id: string,
  scale: "empty" | "240" | "5000",
  turns: number,
  measures: string,
  samples: number,
  pageLimit?: number,
) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath: string) => dbFile(basePath, turns),
    async run(basePath: string) {
      return await openT3Session(basePath, turns, pageLimit);
    },
  };
}

const scenario = process.env.BENCH_SCENARIO || "session-open";

async function* readT3History(basePath: string) {
  const runtime = ManagedRuntime.make(makeLayer(dbFile(basePath, LARGE_TURNS)));
  const threadId = Contracts.ThreadId.make(SESSION_ID);
  const visibleMessages = (items: readonly any[]) => items.flatMap((entry) => {
    const item = entry.item ?? entry;
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    return [{ role: item.type === "user_message" ? "user" as const : "assistant" as const, text: item.text }];
  });
  try {
    const store = await runtime.runPromise(ProjectionStore.ProjectionStoreV2);
    const snapshot = await runtime.runPromise(store.getThreadSnapshotWindow(threadId, {
      rowLimit: HistoryPaging.THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: HistoryPaging.THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      pruneOffWindowMessages: true,
      deferWork: "turn",
    }));
    const bounded = ThreadStream.buildBoundedThreadStreamSnapshot({
      ...snapshot,
      pruneOffWindowMessages: true,
    });
    yield visibleMessages(bounded.projection.turnItems);
    let cursor = bounded.historyCursor;
    while (cursor) {
      const page = await runtime.runPromise(store.getThreadHistoryPage(threadId, cursor, undefined, false, "deferred-turns"));
      yield visibleMessages(page.items);
      if (page.nextCursor === cursor) throw new Error("T3 history cursor did not advance");
      cursor = page.nextCursor;
    }
  } finally {
    await runtime.dispose();
  }
}

const definition =
  scenario === "history-page"
    ? {
        async seed(basePath: string) {
          await seedT3Session(basePath, LARGE_TURNS);
        },
        cases: historyNavigationCases(
          readT3History,
          "T3 UI 默认快照窗口与 getThreadHistoryPage 向上翻页",
          (basePath: string) => dbFile(basePath, LARGE_TURNS),
        ),
      }
    : {
          async seed(basePath: string) {
            await seedT3Session(basePath, 0);
            await seedT3Session(basePath, TURNS);
            await seedT3Session(basePath, LARGE_TURNS);
          },
          cases: [
            openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
            openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
            openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),

          ],
        };

await runAdapterMain(import.meta.url, definition);
