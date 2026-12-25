import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { historyNavigationCases } from "../../history-page/navigation.ts";
import { LARGE_TURNS, userTurnText, assistantTurnText } from "../../session-open/workload.ts";

const etaRoot = process.env.ETA_ROOT;
const native = (path) => import(pathToFileURL(join(etaRoot, "apps/eta/src", path)).href);
const { openDatabase, loadMigrations, applyMigrations } = await native("db.ts");
const { MachineStore } = await native("machines/store.ts");
const { ProjectStore } = await native("projects/store.ts");
const { ConversationStore } = await native("conversations/store.ts");
const { Timeline } = await native("conversations/timeline.ts");
const databaseFile = (basePath) => join(`${basePath}-native-history`, "eta.sqlite");

async function seed(basePath) {
  const db = openDatabase(databaseFile(basePath));
  try {
    applyMigrations(db, loadMigrations());
    const machine = new MachineStore(db).ensurePrimary({ name: "benchmark", home: basePath, os: process.platform });
    const project = new ProjectStore(db).create({ machineId: machine.id, path: basePath, name: "benchmark" });
    const conversation = new ConversationStore(db).create({ projectId: project.id, kind: "group", name: "benchmark", agentIds: [] });
    const timeline = new Timeline(db);
    db.transaction(() => {
      for (let index = 0; index < LARGE_TURNS; index++) {
        const user = timeline.append({ conversationId: conversation.id, kind: "message", author: "user", text: userTurnText(index) });
        timeline.append({ conversationId: conversation.id, kind: "message", author: "agent", agentId: "benchmark", text: assistantTurnText(index), replyToId: user.id, rootMessageId: user.id });
      }
    })();
  } finally {
    db.close();
  }
}

async function* read(basePath) {
  const db = openDatabase(databaseFile(basePath));
  try {
    const conversation = new ConversationStore(db).list()[0];
    if (!conversation) throw new Error("Missing Eta benchmark conversation");
    const timeline = new Timeline(db);
    let anchor = { kind: "newest" };
    for (;;) {
      // conversations.history uses 50 rows when the Web/TUI client omits limit.
      const page = timeline.history(conversation.id, anchor, 50);
      yield page.messages.filter((message) => message.kind === "message" && (message.author === "user" || message.author === "agent"))
        .map((message) => ({ role: message.author === "user" ? "user" : "assistant", text: message.text }));
      if (!page.hasMore) return;
      const first = page.messages[0];
      if (!first) throw new Error("Eta history reported older messages without a cursor");
      anchor = { kind: "before", seq: first.seq };
    }
  } finally {
    db.close();
  }
}

await runAdapterMain(import.meta.url, {
  seed,
  cases: historyNavigationCases(read, "Eta conversations.history 的 Timeline SQLite 路径，默认每页 50 条", databaseFile),
});
