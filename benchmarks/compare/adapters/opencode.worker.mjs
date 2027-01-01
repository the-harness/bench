import { historyNavigationCases } from "../../history-page/navigation.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import {
  assistantTurnText,
  LARGE_TURNS,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const opencodeRoot = process.env.OPENCODE_ROOT;
const require = createRequire(join(opencodeRoot, "packages/core/package.json"));
const { DateTime, Effect, Schema, ManagedRuntime } = await import(
  pathToFileURL(require.resolve("effect")).href
);
const { AppNodeBuilder } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/effect/app-node-builder.ts")).href
);
const { LayerNode } = await import(
  pathToFileURL(join(opencodeRoot, "packages/util/src/effect/layer-node.ts")).href
);
const { Global } = await import(
  pathToFileURL(join(opencodeRoot, "packages/util/src/global.ts")).href
);
const { Database } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/database/database.ts")).href
);
const { ProjectTable } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/project/sql.ts")).href
);
const { SessionHistory } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/session/history.ts")).href
);
const { SessionMessageTable, SessionPartTable, SessionTable } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/session/sql.ts")).href
);
const { SessionStore } = await import(
  pathToFileURL(join(opencodeRoot, "packages/core/src/session/store.ts")).href
);
const { Agent } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/agent.ts")).href
);
const { Model } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/model.ts")).href
);
const { Money } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/money.ts")).href
);
const { Project } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/project.ts")).href
);
const { Provider } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/provider.ts")).href
);
const { AbsolutePath } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/schema.ts")).href
);
const { Session } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/session.ts")).href
);
const { SessionMessage } = await import(
  pathToFileURL(join(opencodeRoot, "packages/schema/src/session-message.ts")).href
);

const encodeMessage = Schema.encodeSync(SessionMessage.Info);
const sessionID = Session.ID.make("ses_bench_session_open");
const projectID = Project.ID.make("proj_bench");

function dbFile(basePath, turns) {
  return join(`${basePath}-${String(turns)}`, "opencode.db");
}

function makeLayer(path) {
  return AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, SessionStore.node]), [
    Database.node.replace(Database.layer({ path })),
  ]);
}

async function seedOpencodeSession(basePath, turns) {
  const path = dbFile(basePath, turns);
  mkdirSync(dirname(path), { recursive: true });
  const baseTime = 1_700_000_000_000;
  const model = { id: Model.ID.make("bench"), providerID: Provider.ID.make("bench") };

  const program = Effect.gen(function* () {
    const db = (yield* Database.Service).db;
    yield* db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: AbsolutePath.make(tmpdir()), sandboxes: [] })
      .run()
      .pipe(Effect.orDie);
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: projectID,
        slug: "bench",
        directory: AbsolutePath.make(tmpdir()),
        version: "bench",
      })
      .run()
      .pipe(Effect.orDie);

    const msgRows = [];
    const partRows = [];

    for (let index = 0; index < turns; index++) {
      const userId = SessionMessage.ID.make(`msg_u_${String(index)}`);
      const userEncoded = encodeMessage(
        SessionMessage.User.make({
          id: userId,
          type: "user",
          text: userTurnText(index),
          time: { created: DateTime.makeUnsafe(baseTime + index * 2) },
        }),
      );
      const { id: _uid, type: _utype, ...userData } = userEncoded;
      msgRows.push({
        id: userId,
        session_id: sessionID,
        type: "user",
        seq: index * 2,
        time_created: userEncoded.time.created,
        data: userData,
      });

      const asstId = SessionMessage.ID.make(`msg_a_${String(index)}`);
      const asstEncoded = encodeMessage(
        SessionMessage.Assistant.make({
          id: asstId,
          type: "assistant",
          agent: Agent.ID.make("build"),
          model,
          content: [],
          cost: Money.USD.make(0),
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: {
            created: DateTime.makeUnsafe(baseTime + index * 2 + 1),
            completed: DateTime.makeUnsafe(baseTime + index * 2 + 1),
          },
        }),
      );
      const { id: _aid, type: _atype, ...asstData } = asstEncoded;
      msgRows.push({
        id: asstId,
        session_id: sessionID,
        type: "assistant",
        seq: index * 2 + 1,
        time_created: asstEncoded.time.created,
        data: asstData,
      });
      partRows.push({
        message_id: asstId,
        session_id: sessionID,
        ordinal: 0,
        type: "text",
        time_created: baseTime + index * 2 + 1,
        time_updated: baseTime + index * 2 + 1,
        data: SessionHistory.encodePart({ type: "text", text: assistantTurnText(index) }),
      });
    }

    const chunkSize = 200;
    for (let offset = 0; offset < msgRows.length; offset += chunkSize) {
      yield* db
        .insert(SessionMessageTable)
        .values(msgRows.slice(offset, offset + chunkSize))
        .run()
        .pipe(Effect.orDie);
    }
    for (let offset = 0; offset < partRows.length; offset += chunkSize) {
      yield* db
        .insert(SessionPartTable)
        .values(partRows.slice(offset, offset + chunkSize))
        .run()
        .pipe(Effect.orDie);
    }
  });

  await Effect.runPromise(program.pipe(Effect.provide(makeLayer(path))));
}

async function openOpencodeSession(basePath, turns, limit = 30) {
  const start = performance.now();
  const path = dbFile(basePath, turns);
  const program = Effect.gen(function* () {
    const store = yield* SessionStore.Service;
    yield* store.get(sessionID);
    const messages = yield* store.messages({ sessionID, limit, order: "desc" });
    serializeHistoryPage(messages, 0, turns, limit);
    return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
  });
  return await Effect.runPromise(program.pipe(Effect.provide(makeLayer(path))));
}

function openCase(id, scale, turns, measures, samples, limit) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => dbFile(basePath, turns),
    async run(basePath) {
      return await openOpencodeSession(basePath, turns, limit);
    },
  };
}

const scenario = process.env.BENCH_SCENARIO || "session-open";

async function* readOpencodeHistory(basePath) {
  const runtime = ManagedRuntime.make(makeLayer(dbFile(basePath, LARGE_TURNS)));
  try {
    const store = await runtime.runPromise(SessionStore.Service);
    await runtime.runPromise(store.get(sessionID));
    let cursor;
    while (true) {
      const page = await runtime.runPromise(store.messages({
        sessionID,
        limit: 20,
        order: "desc",
        ...(cursor ? { cursor } : {}),
      }));
      if (!page.length) return;
      yield page.toReversed().map((message) => ({
        role: message.type,
        text: message.type === "user" ? message.text : message.content
          .filter((part) => part.type === "text").map((part) => part.text).join(""),
      }));
      cursor = { id: page[page.length - 1].id, direction: "next" };
    }
  } finally {
    await runtime.dispose();
  }
}

const definition =
  scenario === "history-page"
    ? {
        async seed(basePath) {
          await seedOpencodeSession(basePath, LARGE_TURNS);
        },
        cases: historyNavigationCases(
          readOpencodeHistory,
          "OpenCode UI 默认消息窗口：初始 20 条，向上翻页每页 20 条",
          (basePath) => dbFile(basePath, LARGE_TURNS),
        ),
      }
    : {
          async seed(basePath) {
            await seedOpencodeSession(basePath, 0);
            await seedOpencodeSession(basePath, TURNS);
            await seedOpencodeSession(basePath, LARGE_TURNS);
          },
          cases: [
            openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
            openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
            openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),

          ],
        };

await runAdapterMain(import.meta.url, definition);
