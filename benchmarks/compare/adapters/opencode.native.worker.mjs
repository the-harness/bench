import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import { MULTI_SESSION_CASES, MULTI_SESSION_SEED_TURNS, multiSessionArrivalGate, multiSessionPrompt, multiSessionToolSequence, seedMultiSessionWorkDir, startLoopDelayMonitor, summarizeMultiSession, validateMultiSessionFiles } from "../support/multi-session.mjs";
const root = process.env.OPENCODE_ROOT;
const require = createRequire(join(root, "packages/core/package.json"));
const moduleAt = (path) => import(pathToFileURL(join(root, path)).href);
const { Effect, Layer, Schema, DateTime } = await import(pathToFileURL(require.resolve("effect")).href);
const [{ AppNodeBuilder }, { LayerNode }, { Session }, { Database }, { Config }, { Global }, { ModelsDev }, { LocationServiceMap }, { SessionMessage }, { SessionHistory }, tables] = await Promise.all([
  moduleAt("packages/core/src/effect/app-node-builder.ts"), moduleAt("packages/util/src/effect/layer-node.ts"), moduleAt("packages/core/src/session.ts"), moduleAt("packages/core/src/database/database.ts"), moduleAt("packages/core/src/config.ts"), moduleAt("packages/util/src/global.ts"), moduleAt("packages/core/src/models-dev.ts"), moduleAt("packages/core/src/location-service-map.ts"), moduleAt("packages/schema/src/session-message.ts"), moduleAt("packages/core/src/session/history.ts"), moduleAt("packages/core/src/session/sql.ts"),
]);
const { SessionMessageTable, SessionPartTable } = tables;
const encode = Schema.encodeSync(SessionMessage.Info);
const scenario = process.env.BENCH_SCENARIO;
let server;
async function seedHistory(db, sessionID, turns) {
  const messages = [], parts = [];
  for (let i = 0; i < turns; i++) {
    const time = DateTime.makeUnsafe(1700000000000 + i * 2);
    const user = encode(SessionMessage.User.make({ id: `msg_${sessionID}_u${i}`, type: "user", text: `Turn ${i}: inspect native workspace file.`, time: { created: time } }));
    const assistant = encode(SessionMessage.Assistant.make({ id: `msg_${sessionID}_a${i}`, type: "assistant", agent: "build", model: { id: "bench", providerID: "bench" }, content: [], finish: "stop", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: time, completed: time } }));
    for (const [offset, value] of [user, assistant].entries()) {
      const { id, type, ...data } = value;
      messages.push({ id, type, session_id: sessionID, seq: -1000000 + i * 2 + offset, time_created: value.time.created, data });
    }
    parts.push({ message_id: assistant.id, session_id: sessionID, ordinal: 0, type: "text", time_created: 1700000000000 + i * 2, time_updated: 1700000000000 + i * 2, data: SessionHistory.encodePart({ type: "text", text: `[${i}] ${"Inspecting workspace files and preparing tool execution. ".repeat(6).slice(0, 300)}` }) });
    parts.push({ message_id: assistant.id, session_id: sessionID, ordinal: 1, type: "tool", time_created: 1700000000000 + i * 2, time_updated: 1700000000000 + i * 2, data: SessionHistory.encodePart({ type: "tool", id: `call_seed_${i}`, name: "read", state: { status: "completed", input: { path: "seed.txt" }, content: [{ type: "text", text: `[${i}] ${"export const seedValue = 42;\n".repeat(60).slice(0, 1500)}` }] }, time: { created: time, ran: time, completed: time } }) });
  }
  for (let i = 0; i < messages.length; i += 100) await Effect.runPromise(db.insert(SessionMessageTable).values(messages.slice(i, i + 100)).run());
  for (let i = 0; i < parts.length; i += 100) await Effect.runPromise(db.insert(SessionPartTable).values(parts.slice(i, i + 100)).run());
}
async function runNative(basePath, spec) {
  server ??= await startOutOfProcessMockOpenAiServer({ model: "bench" });
  await server.reset({ model: "bench", toolSequence: multiSessionToolSequence({ bashName: "shell" }), streamChunks: spec.streamChunks ?? 1, expectedHistoryText: `[${spec.seedTurns - 1}]` });
  const workDir = mkdtempSync(join(tmpdir(), "bench-opencode-native-"));
  seedMultiSessionWorkDir(workDir);
  const config = {
    model: "bench/bench",
    providers: {
      bench: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: server.baseUrl, apiKey: "bench" },
        models: {
          bench: {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 2_000_000, output: 32_000 },
          },
        },
      },
    },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    experimental: { full_codemode: false },
  };
  const layer = AppNodeBuilder.build(LayerNode.group([Session.node, Database.node, LocationServiceMap.node]), [
    Database.node.replace(Database.configured({ path: join(workDir, "opencode.db") })),
    Global.node.replace(Global.layerWith(Object.fromEntries(["home", "data", "cache", "config", "state", "bin", "log", "repos"].map((key) => [key, join(workDir, key)])))),
    Config.node.replace(Config.configured({ global: false, project: false, content: JSON.stringify(config) })),
    ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
  ]);
  let monitor;
  try {
    return await Effect.runPromise(Effect.gen(function* () {
      const session = yield* Session.Service;
      const db = (yield* Database.Service).db;
      const sessions = [];
      for (let i = 0; i < spec.sessions; i++) {
        const info = yield* session.create({ title: "Native benchmark", location: { directory: workDir }, model: { providerID: "bench", id: "bench" } });
        sessions.push({ id: info.id, sessionID: info.id });
        yield* Effect.promise(() => seedHistory(db, info.id, spec.seedTurns));
      }
      monitor = startLoopDelayMonitor();
      const start = performance.now();
      const waitForArrival = multiSessionArrivalGate(spec.sessions);
      yield* Effect.forEach(sessions, ({ id, sessionID }, index) => Effect.gen(function* () {
        yield* Effect.promise(() => waitForArrival(index));
        for (let turn = 0; turn < spec.turnsPerSession; turn++) {
          yield* session.prompt({ sessionID, text: multiSessionPrompt(id, turn), resume: false });
          yield* session.resume(sessionID);
          yield* session.wait(sessionID);
        }
      }), { concurrency: "unbounded" });
      const durationMs = performance.now() - start;
      const delay = monitor.stop(); monitor = undefined;
      const stats = yield* Effect.promise(() => server.stats());
      if (spec.turnsPerSession === 3) validateMultiSessionFiles(workDir, sessions.map((s) => s.id));
      const summary = summarizeMultiSession({ durationMs, sessions: spec.sessions, turnsPerSession: spec.turnsPerSession, stats, ...delay });
      return scenario === "agent-step" ? { durationMs: summary.metrics.stepP50Ms, metrics: summary.metrics } : summary;
    }).pipe(Effect.scoped, Effect.provide(layer)));
  } finally { monitor?.stop(); rmSync(workDir, { recursive: true, force: true }); }
}
const cases = scenario === "agent-step" ? [12, 120].map((turns) => ({ id: `step-${turns}-turn`, scale: `step-${turns}-turn`, measures: `${turns} 轮编码历史后原生 read 工具 SSE 完成到携带真实文件结果的下一请求`, samples: 5, run: (basePath) => runNative(basePath, { sessions: 1, turnsPerSession: 1, seedTurns: turns }) })) : MULTI_SESSION_CASES.map((spec) => ({ ...spec, measures: spec.measures.replace("bash", "shell"), run: (basePath) => runNative(basePath, { ...spec, seedTurns: MULTI_SESSION_SEED_TURNS }) }));
await runAdapterMain(import.meta.url, { seed() {}, cases }, async () => { await server?.close(); });
