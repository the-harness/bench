import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { historyNavigationCases } from "../../history-page/navigation.ts";
import { TURNS, LARGE_TURNS, userTurnText, assistantTurnText } from "../../session-open/workload.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import {
  MULTI_SESSION_CASES,
  MULTI_SESSION_SEED_TURNS,
  MULTI_SESSION_SYSTEM_PROMPT,
  multiSessionToolSequence,
  multiSessionPrompt,
  multiSessionArrivalGate,
  validateMultiSessionFiles,
  seedMultiSessionWorkDir,
  sessionIdFor,
  startLoopDelayMonitor,
  summarizeMultiSession,
} from "../support/multi-session.mjs";

const native = await import(pathToFileURL(process.env.MINIMAX_CODE_ENTRY).href);
native.configureLocalRuntimeLogging({ loggerOptions: { colorize: false } });
const scenario = process.env.BENCH_SCENARIO ?? "session-open";
const hosts = new Map();
let stepServer;
let multiServer;

async function open(dataDir, workDir = dataDir, baseUrl) {
  const config = {
    ...native.getDefaultLocalRuntimeConfig(),
    dataDir,
    defaultModel: "custom_provider:bench/mock-model",
    custom_provider: {
      bench: {
        api: "openai-completions",
        options: { apiKey: "bench", baseURL: baseUrl ?? "http://127.0.0.1:1/v1" },
        models: {
          "mock-model": { name: "mock-model", limit: { context: 200_000, output: 4096 } },
        },
      },
    },
    defaultWorkspaceDir: workDir,
    permissionMode: "auto",
    promptSuggestion: { enabled: false },
    sessionTitle: { enabled: false },
  };
  return native.createEmbeddedRuntimeHost({
    dataDir,
    defaultWorkspaceDir: workDir,
    configGetter: () => config,
    systemPromptOverrides: { customPrompt: MULTI_SESSION_SYSTEM_PROMPT },
  });
}

async function send(host, id, content) {
  const result = await host.cliService.sendMessage({ id, content });
  if (!result.ok) throw new Error(`MiniMax send failed ${JSON.stringify(result)}`);
  let finished = false;
  let done = false;
  for await (const frame of result.source) {
    if (frame.dataJson === "[DONE]") { done = true; continue; }
    if (!frame.dataJson) continue;
    const event = JSON.parse(frame.dataJson);
    if (event.type === "session_status") {
      const status = event.session_status?.type;
      if (status === "error" || status === "aborted") {
        throw new Error(`Native turn failed: ${JSON.stringify(event.session_status)}`);
      }
      if (status === "finished") finished = true;
    }
  }
  if (!finished || !done) throw new Error("Native stream ended without a completed turn");
}

function fixtureDir(base, key) {
  return `${base}-${key}`;
}

function sessionId(base, key) {
  return readFileSync(join(fixtureDir(base, key), "benchmark-session-id"), "utf8");
}

async function seedDisplay(base, turns) {
  const fixture = fixtureDir(base, turns);
  const dataDir = join(fixture, "runtime");
  mkdirSync(dataDir, { recursive: true });
  const host = await open(dataDir);
  let id;
  try {
    const created = await host.cliService.createSession({ name: "mavis", workspaceDir: dataDir });
    id = created.sessionId;
    if (!id) throw new Error("No native session id");
  } finally {
    await host.apiHost.close();
  }
  const database = new native.DatabaseClient({ dataDir });
  try {
    const sessions = native.createSessionRepository({ db: database.db });
    const provider = native.createSessionSystemCanonicalHistoryProvider({ dataDir, sessions });
    const canonical = [];
    const display = [];
    for (let index = 0; index < turns; index++) {
      const timestamp = 1_700_000_000_000 + index * 2;
      const turnId = `seed-turn-${index}`;
      const messages = [
        { role: "user", content: userTurnText(index), timestamp, hostMetadata: { immediateSendBatchId: `seed-${index}` } },
        {
          role: "assistant", content: [{ type: "text", text: assistantTurnText(index) }], timestamp: timestamp + 1,
          api: "openai-completions", provider: "custom_provider:bench", model: "mock-model", stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      ];
      const change = { turnId, reason: "messageDelta", messages, operation: { id: `seed-${index}`, kind: "append" } };
      const records = messages.map((message, index) => native.canonicalRecord({ change, message, turnId, index }));
      canonical.push(...records);
      display.push(
        { msg_id: `seed-${String(index * 2).padStart(6, "0")}`, canonical_message_id: records[0].message_id,
          role: "user", msg_content: userTurnText(index), timestamp, turnId },
        { msg_id: `seed-${String(index * 2 + 1).padStart(6, "0")}`, canonical_message_id: records[1].message_id,
          role: "assistant", msg_content: assistantTurnText(index), timestamp: timestamp + 1, turnId },
      );
    }
    const session = await sessions.get(id);
    if (!session) throw new Error("Native fixture session not found");
    const paths = await native.createSessionHistoryLocationResolver({ dataDir, sessions }).allocate(session);
    await native.createCanonicalHistoryFileAdapter().replace(paths.messages, canonical);
    const snapshot = await provider.read(id);
    if (snapshot.messages.length !== turns * 2 || new Set(snapshot.turnIdVector).size !== turns) {
      throw new Error("Native full history seed message/turn count mismatch");
    }
    await native.createMessageRepository({ db: database.db }).replace({ sessionId: id, messages: display });
    writeFileSync(join(fixture, "benchmark-session-id"), id);
  } finally {
    database.close();
  }
}

async function readHost(base, key) {
  const dataDir = fixtureDir(base, key);
  if (!hosts.has(dataDir)) hosts.set(dataDir, await open(join(dataDir, "runtime")));
  return hosts.get(dataDir);
}

async function loadInitialPage(host, id) {
  const [, page] = await Promise.all([
    host.cliService.getSession({ id }),
    host.cliService.getMessages({ id }),
  ]);
  return page;
}

function repeatToLength(text, length) {
  return text.repeat(Math.ceil(length / text.length)).slice(0, length);
}

async function seedAgent(base, turns, step = true) {
  const fixture = fixtureDir(base, turns);
  const dataDir = join(fixture, "runtime");
  const workspaceDir = join(fixture, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  seedMultiSessionWorkDir(workspaceDir);
  const host = await open(dataDir, workspaceDir);
  let id;
  try {
    const created = await host.cliService.createSession({ name: "mavis", workspaceDir });
    id = created.sessionId;
    if (!id) throw new Error("No native session id");
  } finally {
    await host.apiHost.close();
  }
  const database = new native.DatabaseClient({ dataDir });
  try {
    const sessions = native.createSessionRepository({ db: database.db });
    const provider = native.createSessionSystemCanonicalHistoryProvider({ dataDir, sessions });
    const display = [];
    const usage = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    for (let index = 0; index < turns; index++) {
      const turnId = `seed-turn-${index}`;
      const timestamp = 1_700_000_000_000 + index * 3;
      const user = {
        role: "user",
        hostMetadata: { immediateSendBatchId: `seed-${index}` },
        content: step
          ? `Turn ${index}: verify agent step transition and context serialization.`
          : userTurnText(index),
        timestamp,
      };
      const text = step
        ? `[${index}] ${repeatToLength("Inspecting workspace files and preparing tool execution for the current step. ", 300)}`
        : assistantTurnText(index);
      const toolCallId = `call_seed_${index}`;
      const assistant = {
        role: "assistant",
        content: [
          { type: "text", text },
          ...(step ? [{
            type: "toolCall", id: toolCallId, name: "read_file",
            arguments: { path: `packages/pkg-${index % 10}/src/index.ts`, turn: index },
          }] : []),
        ],
        api: "openai-completions",
        provider: "custom_provider:bench",
        model: "mock-model",
        usage,
        stopReason: step ? "toolUse" : "stop",
        timestamp: timestamp + 1,
      };
      const messages = [user, assistant];
      if (step) {
        messages.push({
          role: "toolResult", toolCallId, toolName: "read_file",
          content: [{
            type: "text",
            text: `[${index}] ${repeatToLength('{"ok":true,"line":42,"content":"export function stepTransition(input: unknown) { return input; }"}\n', 1500)}`,
          }],
          isError: false,
          timestamp: timestamp + 2,
        });
      }
      const snapshot = await provider.append({
        sessionId: id, turnId, reason: "messageDelta",
        operation: { id: `seed-${index}`, kind: "append" }, messages,
      });
      const identities = snapshot.identityVector.slice(-messages.length);
      display.push(
        { msg_id: `user-${index}`, canonical_message_id: identities[0], role: "user", msg_content: user.content, timestamp, turnId },
        { msg_id: `assistant-${index}`, canonical_message_id: identities[1], role: "assistant", msg_content: text, timestamp: timestamp + 1, turnId },
      );
    }
    const snapshot = await provider.read(id);
    if (snapshot.messages.length !== turns * (step ? 3 : 2)) {
      throw new Error("Native seeded canonical history count mismatch");
    }
    await native.createMessageRepository({ db: database.db }).replace({ sessionId: id, messages: display });
    writeFileSync(join(fixture, "benchmark-session-id"), id);
  } finally {
    database.close();
  }
}

async function cloneAgent(base, key, baseUrl) {
  const workDir = mkdtempSync(join(tmpdir(), "bench-minimax-"));
  cpSync(fixtureDir(base, key), workDir, { recursive: true });
  const id = sessionId(base, key);
  const dataDir = join(workDir, "runtime");
  const workspaceDir = join(workDir, "workspace");
  const database = new native.DatabaseClient({ dataDir });
  try {
    const sessions = native.createSessionRepository({ db: database.db });
    await sessions.rebindWorkspace(id, { workspaceDir, isDefaultWorkspace: false });
  } finally {
    database.close();
  }
  try {
    const host = await open(dataDir, workspaceDir, baseUrl);
    return { host, workDir, workspaceDir, sessionId: id };
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

function ptcTool(tool) {
  return {
    ...tool,
    name: "run_code",
    ...(tool.name === "bash" ? { classifyNativeBashEmptyOutput: true } : {}),
    arguments: JSON.stringify({
      code: `console.log(await tools.${tool.name}(${tool.arguments}));`,
      description: `Benchmark ${tool.name}`,
    }),
  };
}

async function runStep(base, turns) {
  stepServer ??= await startMockOpenAiServer({ model: "mock-model", toolName: "run_code" });
  stepServer.reset({
    model: "mock-model",
    toolName: "run_code",
    toolArguments: JSON.stringify({
      code: 'console.log(await tools.read({path:"seed.txt"}));',
      description: "Read seed file",
    }),
    expectedOutputIncludes: "value_23 = 46",
    expectedHistoryText: Array.from({ length: turns }, (_, index) => [
      `Turn ${index}: verify agent step transition and context serialization.`,
      `[${index}] ${repeatToLength("Inspecting workspace files and preparing tool execution for the current step. ", 300)}`,
      `[${index}] ${repeatToLength('{"ok":true,"line":42,"content":"export function stepTransition(input: unknown) { return input; }"}\n', 1500)}`,
    ]).flat(),
  });
  const { host, workDir, sessionId: id } = await cloneAgent(base, turns, stepServer.baseUrl);
  try {
    await send(host, id, "Read seed.txt and summarize the exported values.");
    return { durationMs: stepServer.transitionMs() };
  } finally {
    await host.apiHost.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runMulti(base, spec) {
  multiServer ??= await startOutOfProcessMockOpenAiServer({ model: "mock-model", toolName: "run_code" });
  await multiServer.reset({
    model: "mock-model",
    toolSequence: multiSessionToolSequence().map(ptcTool),
    streamChunks: spec.streamChunks,
    expectedHistoryText: Array.from({ length: MULTI_SESSION_SEED_TURNS }, (_, index) => [
      userTurnText(index), assistantTurnText(index),
    ]).flat(),
  });
  const { host, workDir, workspaceDir, sessionId: seedId } = await cloneAgent(base, MULTI_SESSION_SEED_TURNS, multiServer.baseUrl);
  seedMultiSessionWorkDir(workspaceDir);
  try {
    const prepared = [];
    for (let index = 0; index < spec.sessions; index++) {
      const externalId = sessionIdFor(index);
      const fork = await host.cliService.forkSession({
        id: seedId, clientRequestId: `bench-fork-${index}`, title: externalId,
        useSuggestedTitle: false, createIsolatedWorktree: false,
      });
      if (!fork.session?.sessionId) throw new Error("Native fork returned no session");
      if (fork.session.title !== externalId) throw new Error("Native fork did not preserve its benchmark title");
      prepared.push({ id: fork.session.sessionId, externalId });
    }
    const loop = startLoopDelayMonitor();
    const start = performance.now();
    const arrival = multiSessionArrivalGate(spec.sessions);
    await Promise.all(prepared.map(async (session, index) => {
      await arrival(index);
      for (let turn = 0; turn < spec.turnsPerSession; turn++) {
        await send(host, session.id, multiSessionPrompt(session.externalId, turn));
      }
    }));
    const durationMs = performance.now() - start;
    const delay = loop.stop();
    const stats = await multiServer.stats();
    validateMultiSessionFiles(workspaceDir, prepared.map((session) => session.externalId));
    return summarizeMultiSession({
      durationMs, sessions: spec.sessions, turnsPerSession: spec.turnsPerSession, stats, ...delay,
      allowNativeBashEmptyOutput: true, expectedSessionIds: prepared.map((session) => session.externalId),
    });
  } finally {
    await host.apiHost.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function definition() {
  if (scenario === "history-page") {
    return {
      async seed(base) { await seedDisplay(base, LARGE_TURNS); },
      cases: historyNavigationCases(
        async function* (base) {
          const host = await readHost(base, LARGE_TURNS);
          const id = sessionId(base, LARGE_TURNS);
          let page = await loadInitialPage(host, id);
          while (true) {
            yield (page.messages ?? []).map((message) => ({ role: message.role, text: message.msgContent }));
            if (!page.hasMore) break;
            if (!page.nextCursor) throw new Error("Native cursor missing");
            page = await host.cliService.getMessages({ id, before: page.nextCursor });
          }
        },
        "native TUI parallel getSession/getMessages → cursor (80-message default)",
        (base) => fixtureDir(base, LARGE_TURNS),
      ),
    };
  }
  if (scenario === "agent-step") {
    return {
      async seed(base) { await seedAgent(base, 12); await seedAgent(base, 120); },
      cases: [12, 120].map((turns) => ({
        id: `step-${turns}-turn`, scale: `step-${turns}-turn`, samples: 5,
        measures: `${turns} 轮编码历史后工具调用响应结束到下一模型请求；原生 PTC read / Auto`,
        storagePath: (base) => fixtureDir(base, turns),
        run: (base) => runStep(base, turns),
      })),
    };
  }
  if (scenario === "multi-session") {
    return {
      async seed(base) { await seedAgent(base, MULTI_SESSION_SEED_TURNS, false); },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        ...spec,
        measures: `${spec.measures}；native PTC / Auto`,
        run: (base) => runMulti(base, spec),
      })),
    };
  }
  return {
    async seed(base) {
      for (const turns of [0, TURNS, LARGE_TURNS]) await seedDisplay(base, turns);
    },
    cases: [0, TURNS, LARGE_TURNS].map((turns) => ({
      id: turns === 0 ? "open-empty-session" : turns === TURNS ? "open-240-turn" : "open-5000-batch",
      scale: turns === 0 ? "empty" : String(turns),
      samples: turns === LARGE_TURNS ? 5 : 10,
      measures: "native TUI parallel getSession/default 80-message getMessages → latest 30 serialized",
      storagePath: (base) => fixtureDir(base, turns),
      async run(base) {
        const host = await readHost(base, turns);
        const id = sessionId(base, turns);
        const start = performance.now();
        const page = await loadInitialPage(host, id);
        serializeHistoryPage((page.messages ?? []).slice(-30), 0, turns);
        return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
      },
    })),
  };
}

await runAdapterMain(import.meta.url, definition(), async () => {
  for (const host of hosts.values()) await host.apiHost.close();
  if (stepServer) await stepServer.close();
  if (multiServer) await multiServer.close();
});
