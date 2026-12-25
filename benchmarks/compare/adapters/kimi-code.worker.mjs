import { historyNavigationCases } from "../../history-page/navigation.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import {
  MULTI_SESSION_CASES,
  MULTI_SESSION_MAX_SESSIONS,
  MULTI_SESSION_SEED_TURNS,
  multiSessionToolSequence,
  multiSessionPrompt,
  multiSessionArrivalGate,
  validateMultiSessionFiles,
  seedMultiSessionWorkDir,
  startLoopDelayMonitor,
  summarizeMultiSession,
} from "../support/multi-session.mjs";
import {
  assistantStreamChunks,
  assistantTurnText,
  LARGE_TURNS,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const kimiRoot = process.env.KIMI_ROOT;
const { createKimiHarness } = await import(
  pathToFileURL(join(kimiRoot, "packages/node-sdk/src/index.ts")).href
);
const { WIRE_PROTOCOL_VERSION } = await import(
  pathToFileURL(join(kimiRoot, "packages/agent-core-v2/src/index.ts")).href
);
const { foldWireRecords } = await import(
  pathToFileURL(join(kimiRoot, "packages/agent-core-v2/src/agent/replayBuilder/fold.ts")).href
);
const { project } = await import(
  pathToFileURL(join(kimiRoot, "packages/agent-core-v2/src/agent/loop/projection.ts")).href
);

const scenario = process.env.BENCH_SCENARIO ?? "session-open";

function homeDirFor(basePath, turns) {
  return `${basePath}-${String(turns)}`;
}

function workDirFor(basePath, turns) {
  return join(homeDirFor(basePath, turns), "workspace");
}

function findSessionDir(homeDir, sessionId) {
  const sessionsRoot = join(homeDir, "sessions");
  for (const wsEntry of nodeFs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!wsEntry.isDirectory()) continue;
    const candidate = join(sessionsRoot, wsEntry.name, sessionId);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`session directory not found for ${sessionId} in ${sessionsRoot}`);
}

import * as nodeFs from "node:fs";

const KIMI_IDENTITY = {
  productName: "kimi-bench",
  version: "0.1.0",
  platform: "kimi_code_cli",
};

async function seedKimiSession(basePath, turns) {
  const homeDir = homeDirFor(basePath, turns);
  const workDir = workDirFor(basePath, turns);
  mkdirSync(workDir, { recursive: true });
  const harness = createKimiHarness({ homeDir, identity: KIMI_IDENTITY });
  let sessionId;
  try {
    const session = await harness.createSession({ workDir });
    sessionId = session.id;
    await session.close();
  } finally {
    await harness.close();
  }
  if (turns > 0) {
    const sessionDir = findSessionDir(homeDir, sessionId);
    const agentDir = join(sessionDir, "agents", "main");
    mkdirSync(agentDir, { recursive: true });
    const wirePath = join(agentDir, "wire.jsonl");
    const lines = [];
    if (!existsSync(wirePath)) {
      lines.push(
        JSON.stringify({
          type: "metadata",
          protocol_version: WIRE_PROTOCOL_VERSION,
          created_at: 1_700_000_000_000,
        }),
      );
    }
    for (let index = 0; index < turns; index++) {
      const userText = userTurnText(index);
      lines.push(
        JSON.stringify({
          type: "turn.prompt",
          input: [{ type: "text", text: userText }],
          origin: { kind: "user" },
        }),
        JSON.stringify({
          type: "context.append_message",
          message: {
            role: "user",
            content: [{ type: "text", text: userText }],
            toolCalls: [],
            origin: { kind: "user" },
          },
        }),
        JSON.stringify({
          type: "context.append_message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: assistantTurnText(index) }],
            toolCalls: [],
          },
        }),
      );
    }
    appendFileSync(wirePath, `${lines.join("\n")}\n`);
  }
  return sessionId;
}

const sessionIds = new Map();

async function openKimiSession(basePath, turns) {
  const start = performance.now();
  const homeDir = homeDirFor(basePath, turns);
  const workDir = workDirFor(basePath, turns);
  let sessionId = sessionIds.get(turns);
  if (!sessionId) {
    const { readdirSync } = nodeFs;
    for (const wsEntry of readdirSync(join(homeDir, "sessions"), { withFileTypes: true })) {
      if (!wsEntry.isDirectory()) continue;
      for (const sEntry of readdirSync(join(homeDir, "sessions", wsEntry.name), {
        withFileTypes: true,
      })) {
        if (sEntry.isDirectory()) {
          sessionId = sEntry.name;
          break;
        }
      }
    }
    sessionIds.set(turns, sessionId);
  }
  const harness = createKimiHarness({ homeDir, identity: KIMI_IDENTITY });
  try {
    const session = await harness.resumeSession({ id: sessionId, workDir });
    const replay = session.getResumeState()?.agents.main?.replay;
    if (!replay) throw new Error("Kimi resume returned no main-agent transcript");
    const messages = replay.filter((record) => record.type === "message");
    serializeHistoryPage(messages.slice(-30), 0, turns);
    const durationMs = performance.now() - start;
    await session.close();
    return { durationMs, metrics: { messages: Math.min(30, turns * 2) } };
  } finally {
    await harness.close();
  }
}

function openCase(id, scale, turns, measures, samples) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => join(homeDirFor(basePath, turns), "sessions"),
    async run(basePath) {
      return await openKimiSession(basePath, turns);
    },
  };
}

function resolveSessionId(homeDir, key) {
  let sessionId = sessionIds.get(key);
  if (!sessionId) {
    const { readdirSync } = nodeFs;
    for (const wsEntry of readdirSync(join(homeDir, "sessions"), { withFileTypes: true })) {
      if (!wsEntry.isDirectory()) continue;
      for (const sEntry of readdirSync(join(homeDir, "sessions", wsEntry.name), {
        withFileTypes: true,
      })) {
        if (sEntry.isDirectory()) {
          sessionId = sEntry.name;
          break;
        }
      }
    }
    sessionIds.set(key, sessionId);
  }
  return sessionId;
}

function readWireRecords(homeDir, key) {
  const sessionId = resolveSessionId(homeDir, key);
  const sessionDir = findSessionDir(homeDir, sessionId);
  const wirePath = join(sessionDir, "agents", "main", "wire.jsonl");
  const content = nodeFs.readFileSync(wirePath, "utf8");
  const records = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    records.push(JSON.parse(line));
  }
  return records;
}

async function* navigateKimiHistory(basePath) {
  const homeDir = homeDirFor(basePath, LARGE_TURNS);
  const harness = createKimiHarness({ homeDir, identity: KIMI_IDENTITY });
  const { ConversationService } = await import(pathToFileURL(join(kimiRoot,
    "packages/kap-server/src/services/conversation/conversationService.ts")).href);
  const conversations = new ConversationService(harness.rpc.app);
  try {
    const feed = await conversations.feed(resolveSessionId(homeDir, LARGE_TURNS), "main");
    let before;
    let limit = 10;
    while (true) {
      const page = await feed.page(before, limit);
      yield page.turns.flatMap((turn) => turn.items.flatMap((item) =>
        item.type === "user_message" ? [{ role: "user", text: item.text }]
          : item.type === "assistant_message" ? [{ role: "assistant", text: item.text }] : []));
      if (!page.has_more) return;
      const next = page.turns[0]?.ordinal;
      if (next === undefined || next === before) throw new Error("Kimi history cursor did not advance");
      before = next;
      limit = 20;
    }
  } finally {
    conversations.dispose();
    await harness.close();
  }
}

function repeatToLength(seed, targetLength) {
  if (seed.length >= targetLength) return seed.slice(0, targetLength);
  return seed.repeat(Math.ceil(targetLength / seed.length)).slice(0, targetLength);
}

const STEP_TIERS = {
  "12": { key: "12", turns: 12, assistantChars: 300, toolResultChars: 1_500 },
  "120": { key: "120", turns: 120, assistantChars: 300, toolResultChars: 1_500 },
};

async function seedKimiStepSession(basePath, spec) {
  const homeDir = homeDirFor(basePath, spec.key);
  const workDir = workDirFor(basePath, spec.key);
  mkdirSync(workDir, { recursive: true });
  const harness = createKimiHarness({ homeDir, identity: KIMI_IDENTITY });
  let sessionId;
  try {
    const session = await harness.createSession({ workDir });
    sessionId = session.id;
    await session.close();
  } finally {
    await harness.close();
  }
  const sessionDir = findSessionDir(homeDir, sessionId);
  const agentDir = join(sessionDir, "agents", "main");
  mkdirSync(agentDir, { recursive: true });
  const wirePath = join(agentDir, "wire.jsonl");
  const lines = [];
  if (!existsSync(wirePath)) {
    lines.push(
      JSON.stringify({
        type: "metadata",
        protocol_version: WIRE_PROTOCOL_VERSION,
        created_at: 1_700_000_000_000,
      }),
    );
  }
  const assistantTemplate = repeatToLength(
    "Inspecting workspace files and preparing tool execution for the current step. ",
    spec.assistantChars,
  );
  const toolResultTemplate = repeatToLength(
    '{"ok":true,"line":42,"content":"export function stepTransition(input: unknown) { return input; }"}\n',
    spec.toolResultChars,
  );
  const summaryTemplate = spec.summaryChars
    ? repeatToLength(
        "Compacted handoff summary of prior investigation steps, file paths, and tool outcomes. ",
        spec.summaryChars,
      )
    : "";
  for (let index = 0; index < spec.turns; index++) {
    const turnId = String(index);
    const toolCallId = `call_seed_${turnId}`;
    const args = JSON.stringify({
      path: `packages/pkg-${String(index % 10)}/src/index.ts`,
      turn: index,
    });
    const userText = `Turn ${turnId}: verify agent step transition and context serialization.`;
    lines.push(
      JSON.stringify({
        type: "turn.prompt",
        input: [{ type: "text", text: userText }],
        origin: { kind: "user" },
      }),
      JSON.stringify({
        type: "context.append_message",
        message: {
          role: "user",
          content: [{ type: "text", text: userText }],
          toolCalls: [],
          origin: { kind: "user" },
        },
      }),
      JSON.stringify({
        type: "context.append_message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `[${turnId}] ${assistantTemplate}` }],
          toolCalls: [{ type: "function", id: toolCallId, name: "read_file", arguments: args }],
        },
      }),
      JSON.stringify({
        type: "context.append_message",
        message: {
          role: "tool",
          toolCallId,
          content: [{ type: "text", text: `[${turnId}] ${toolResultTemplate}` }],
        },
      }),
    );
    if (
      spec.compactEveryTurns &&
      (index + 1) % spec.compactEveryTurns === 0 &&
      index + 1 < spec.turns
    ) {
      lines.push(
        JSON.stringify({
          type: "context.apply_compaction",
          agentId: "main",
          summary: summaryTemplate,
          contextSummary: summaryTemplate,
          compactedCount: spec.compactEveryTurns * 3,
          tokensBefore: 800_000,
          tokensAfter: 50_000,
          keptUserMessageCount: 0,
        }),
      );
    }
  }
  appendFileSync(wirePath, `${lines.join("\n")}\n`);
  return sessionId;
}

let kimiMockServerPromise;
let kimiMultiServerPromise;

function getKimiMockServer() {
  kimiMockServerPromise ??= startMockOpenAiServer({
    model: "fake-model",
    toolName: "NotifyUser",
    toolArguments: JSON.stringify({ title: "Bench", message: "ok" }),
  });
  return kimiMockServerPromise;
}

function getKimiMultiServer() {
  kimiMultiServerPromise ??= startOutOfProcessMockOpenAiServer({
    model: "fake-model",
    toolName: "NotifyUser",
    toolArguments: JSON.stringify({ title: "Bench", message: "ok" }),
  });
  return kimiMultiServerPromise;
}

async function seedKimiMultiSession(basePath) {
  const homeDir = homeDirFor(basePath, "multi");
  const workDir = workDirFor(basePath, "multi");
  mkdirSync(workDir, { recursive: true });
  const harness = createKimiHarness({ homeDir, identity: KIMI_IDENTITY });
  const sessionIds = [];
  try {
    for (let s = 0; s < MULTI_SESSION_MAX_SESSIONS; s++) {
      const session = await harness.createSession({ workDir });
      sessionIds.push(session.id);
      await session.close();
    }
  } finally {
    await harness.close();
  }
  for (const sessionId of sessionIds) {
    const sessionDir = findSessionDir(homeDir, sessionId);
    const agentDir = join(sessionDir, "agents", "main");
    mkdirSync(agentDir, { recursive: true });
    const wirePath = join(agentDir, "wire.jsonl");
    const lines = [
      JSON.stringify({
        type: "metadata",
        protocol_version: WIRE_PROTOCOL_VERSION,
        created_at: 1_700_000_000_000,
      }),
    ];
    for (let index = 0; index < MULTI_SESSION_SEED_TURNS; index++) {
      const userText = userTurnText(index);
      lines.push(
        JSON.stringify({
          type: "turn.prompt",
          agentId: "main",
          turnId: index,
          input: [{ type: "text", text: userText }],
          origin: { kind: "user" },
        }),
        JSON.stringify({
          type: "context.append_message",
          message: { role: "user", content: [{ type: "text", text: userText }], toolCalls: [] },
        }),
        JSON.stringify({
          type: "context.append_message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: assistantTurnText(index) }],
            toolCalls: [],
          },
        }),
        JSON.stringify({ type: "turn.ended", agentId: "main", turnId: index, reason: "completed" }),
      );
    }
    writeFileSync(wirePath, `${lines.join("\n")}\n`);
  }
  writeFileSync(join(homeDir, "multi-sessions.json"), JSON.stringify(sessionIds));
}

async function runKimiMultiSession(basePath, spec) {
  const server = await getKimiMultiServer();

  const srcHomeDir = homeDirFor(basePath, "multi");
  const sessionIds = JSON.parse(readFileSync(join(srcHomeDir, "multi-sessions.json"), "utf8"));
  const needed = new Set(sessionIds.slice(0, spec.sessions));
  const tempRoot = mkdtempSync(join(dirname(basePath), "bench-kimi-multi-"));
  const workHomeDir = join(tempRoot, "home");
  const workDir = join(workHomeDir, "workspace");
  cpSync(srcHomeDir, workHomeDir, {
    recursive: true,
    filter: (src) => {
      if (src === srcHomeDir) return true;
      const parts = src.slice(srcHomeDir.length + 1).split("/");
      if (parts[0] === "sessions" && parts.length >= 3 && !needed.has(parts[2])) return false;
      return true;
    },
  });
  seedMultiSessionWorkDir(workDir);
  await server.reset({
    model: "fake-model",
    toolSequence: multiSessionToolSequence({
      readName: "Read",
      writeName: "Write",
      bashName: "Bash",
      readPath: join(workDir, "seed.txt"),
      writePath: join(workDir, "out-{{sessionId}}.txt"),
      bashCommand: `cat '${join(workDir, "out-{{sessionId}}.txt")}'`,
    }),
    streamChunks: spec.streamChunks,
  });


  const harness = createKimiHarness({
    homeDir: workHomeDir,
    identity: KIMI_IDENTITY,
    uiCapabilities: ["update_panel"],
  });
  try {
    await harness.setConfig({
      providers: {
        local: { type: "openai", baseUrl: server.baseUrl, apiKey: "sk-bench" },
      },
      models: {
        "fake-model": { provider: "local", model: "fake-model", maxContextSize: 200_000 },
      },
      defaultModel: "fake-model",
    });

    const prepared = await Promise.all(
      Array.from({ length: spec.sessions }, async (_, index) => {
        const sessionId = sessionIds[index];
        const session = await harness.resumeSession({ id: sessionId, workDir, permission: "yolo" });
        await session.setPermission("yolo");
        return { sessionId, session };
      }),
    );

    let durationMs = 0;
    let loopDelayP99Ms = 0;
    let loopDelayMaxMs = 0;
    try {
      const loopMonitor = startLoopDelayMonitor();
      const startMs = performance.now();
      const waitForArrival = multiSessionArrivalGate(spec.sessions);
      await Promise.all(
        prepared.map(async ({ sessionId, session }, index) => {
          await waitForArrival(index);
          for (let t = 0; t < spec.turnsPerSession; t++) {
            const done = new Promise((resolve, reject) => {
              const unsub = session.onEvent((event) => {
                if (event.type === "turn.ended") {
                  unsub();
                  resolve(event);
                } else if (event.type === "error") {
                  unsub();
                  reject(new Error(event.message ?? "kimi session error"));
                }
              });
            });
            await session.prompt(multiSessionPrompt(sessionId, t));
            await done;
          }
        }),
      );
      durationMs = performance.now() - startMs;
      ({ loopDelayP99Ms, loopDelayMaxMs } = loopMonitor.stop());
    } finally {
      await Promise.all(prepared.map(({ session }) => session.close()));
    }
    const stats = await server.stats();
    validateMultiSessionFiles(workDir, prepared.map(({ sessionId }) => sessionId));
    return summarizeMultiSession({
      durationMs,
      sessions: spec.sessions,
      turnsPerSession: spec.turnsPerSession,
      stats,
      loopDelayP99Ms,
      loopDelayMaxMs,
    });
  } finally {
    await harness.close();
  }
}

async function runKimiStepTransition(basePath, key) {
  const server = await getKimiMockServer();

  const srcHomeDir = homeDirFor(basePath, key);
  const sessionId = resolveSessionId(srcHomeDir, key);
  const tempRoot = mkdtempSync(join(tmpdir(), "bench-kimi-step-"));
  const workHomeDir = join(tempRoot, "home");
  const workDir = join(workHomeDir, "workspace");
  cpSync(srcHomeDir, workHomeDir, { recursive: true });

  mkdirSync(workDir, { recursive: true });
  seedMultiSessionWorkDir(workDir);
  server.reset({ model: "fake-model", toolName: "Read", toolArguments: JSON.stringify({ path: join(workDir, "seed.txt") }), expectedOutputIncludes: "value_23 = 46" });
  const harness = createKimiHarness({
    homeDir: workHomeDir,
    identity: KIMI_IDENTITY,
    uiCapabilities: ["update_panel"],
  });
  let session;
  try {
    await harness.setConfig({
      providers: {
        local: { type: "openai", baseUrl: server.baseUrl, apiKey: "sk-bench" },
      },
      models: {
        "fake-model": { provider: "local", model: "fake-model", maxContextSize: 200_000 },
      },
      defaultModel: "fake-model",
    });
    session = await harness.resumeSession({ id: sessionId, workDir, permission: "yolo" });
    await session.setPermission("yolo");
    const done = new Promise((resolve, reject) => {
      const unsub = session.onEvent((event) => {
        if (event.type === "turn.ended") {
          unsub();
          resolve(event);
        } else if (event.type === "error") {
          unsub();
          reject(new Error(event.message ?? "kimi session error"));
        }
      });
    });
    await session.prompt("Read seed.txt and summarize the exported values.");
    await done;
    return { durationMs: server.transitionMs() };
  } finally {
    if (session) await session.close();
    await harness.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function buildDefinition() {
  if (scenario === "history-page") {
    return {
      async seed(basePath) {
        await seedKimiSession(basePath, LARGE_TURNS);
      },
      cases: historyNavigationCases(navigateKimiHistory,
        "ConversationService.feed → native page (initial 10 turns, older 20 turns, 1 MiB cap)",
        (basePath) => join(homeDirFor(basePath, LARGE_TURNS), "sessions")),
    };
  }
  if (scenario === "agent-step") {
    return {
      async seed(basePath) {
        await seedKimiStepSession(basePath, STEP_TIERS["12"]);
        await seedKimiStepSession(basePath, STEP_TIERS["120"]);
      },
      cases: [
        {
          id: "step-12-turn",
          scale: "step-12-turn",
          measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => join(homeDirFor(basePath, STEP_TIERS["12"].key), "sessions"),
          run: (basePath) => runKimiStepTransition(basePath, STEP_TIERS["12"].key),
        },
        {
          id: "step-120-turn",
          scale: "step-120-turn",
          measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => join(homeDirFor(basePath, STEP_TIERS["120"].key), "sessions"),
          run: (basePath) => runKimiStepTransition(basePath, STEP_TIERS["120"].key),
        },
      ],
    };
  }
  if (scenario === "multi-session") {
    return {
      async seed(basePath) {
        await seedKimiMultiSession(basePath);
      },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        id: spec.id,
        scale: spec.scale,
        measures: spec.measures,
        samples: spec.samples,
        isolate: true,
        storagePath: (basePath) => join(homeDirFor(basePath, "multi"), "sessions"),
        run: (basePath) => runKimiMultiSession(basePath, spec),
      })),
    };
  }
  return {
    async seed(basePath) {
      await seedKimiSession(basePath, 0);
      await seedKimiSession(basePath, TURNS);
      await seedKimiSession(basePath, LARGE_TURNS);
    },
    cases: [
      openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
      openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
      openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),
    ],
  };
}

await runAdapterMain(import.meta.url, buildDefinition(), async () => {
  if (kimiMockServerPromise) {
    const s = await kimiMockServerPromise;
    await s.close();
  }
  if (kimiMultiServerPromise) {
    const s = await kimiMultiServerPromise;
    await s.close();
  }
});
