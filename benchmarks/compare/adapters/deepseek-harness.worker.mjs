import { historyNavigationCases } from "../../history-page/navigation.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import {
  MULTI_SESSION_CASES,
  MULTI_SESSION_MAX_SESSIONS,
  MULTI_SESSION_SEED_TURNS,
  MULTI_SESSION_SYSTEM_PROMPT,
  multiSessionPrompt,
  multiSessionArrivalGate,
  validateMultiSessionFiles,
  seedMultiSessionWorkDir,
  sessionIdFor,
  startLoopDelayMonitor,
  summarizeMultiSession,
} from "../support/multi-session.mjs";
import {
  assistantStreamChunks,
  assistantTurnText,
  LARGE_TURNS,
  SESSION_ID,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const dshRoot = process.env.DSH_ROOT;
const require = createRequire(
  join(dshRoot, "packages/session/session-persistence-jsonl/package.json"),
);
const { Context } = await import(pathToFileURL(require.resolve("@deepseek-ai/cordis")).href);
const { brandString } = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-brand")).href);
const { checkSessionLog, SESSION_FORMAT_VERSION, SessionLogOffset } = await import(
  pathToFileURL(join(dshRoot, "packages/core/session/lib/index.js")).href
);
const { Session } = await import(
  pathToFileURL(join(dshRoot, "packages/core/session-store/lib/index.js")).href
);
const { ArraySessionData } = await import(
  pathToFileURL(join(dshRoot, "packages/core/session-data/lib/index.js")).href
);
const { PersistedSessionDataService } = await import(
  pathToFileURL(join(dshRoot, "packages/session/session-data-persisted/lib/index.js")).href
);

function createDshSession(ctx, id, header, events, inheritedEventCount, eventState = "snapshot") {
  const service = ctx.get("sessionData") ?? new PersistedSessionDataService(ctx);
  const log = checkSessionLog(id, header, events, inheritedEventCount, eventState);
  return Session.fromData(new ArraySessionData(log, service), { mode: header ? "restore" : "create" });
}
const JsonlPersistence = await import(
  pathToFileURL(join(dshRoot, "packages/session/session-persistence-jsonl/lib/index.js")).href
);

const scenario = process.env.BENCH_SCENARIO ?? "session-open";

function rootDir(basePath, turns) {
  return `${basePath}-${String(turns)}`;
}

async function seedDshSession(basePath, turns) {
  const root = rootDir(basePath, turns);
  mkdirSync(root, { recursive: true });
  const ctx = new Context();
  await ctx.plugin(JsonlPersistence, { root });
  try {
    const id = brandString(SESSION_ID);
    const session = createDshSession(ctx, id);
    for (let index = 0; index < turns; index++) {
      const turn = index + 1;
      session.append("turn/start", { turn });
      session.append("step/start", { turn, step: 1 });
      session.append(
        "user/message",
        {
          id: `user-${String(turn)}`,
          role: "user",
          content: [{ type: "text", text: userTurnText(index) }],
          source: { kind: "user" },
        },
        { surfaceOp: "append" },
      );
      session.append(
        "assistant/message",
        {
          turn,
          step: 1,
          message: {
            id: `assistant-${String(turn)}`,
            role: "assistant",
            provider: "bench",
            model: "bench",
            content: [{ type: "text", text: assistantTurnText(index) }],
            source: { kind: "model", provider: "bench", model: "bench" },
          },
          stream: assistantStreamChunks(index).map((text, chunkIndex) => ({
            t: chunkIndex * 25,
            event: { type: "text-delta", text },
          })),
        },
        { surfaceOp: "append" },
      );
      session.append("step/end", { turn, step: 1 });
      session.append("turn/end", { turn, reason: "completed" });
    }
    const handle = await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: 1_700_000_000_000,
      isSeeded: false,
    });
    const events = session.snapshotEvents();
    if (events.length > 0) {
      await handle.append(events);
    } else {
      await handle.flush();
    }
    await handle.close();
  } finally {
    await ctx.fiber.dispose();
  }
}

async function openDshSession(basePath, turns) {
  const start = performance.now();
  const root = rootDir(basePath, turns);
  const ctx = new Context();
  await ctx.plugin(JsonlPersistence, { root });
  try {
    const id = brandString(SESSION_ID);
    const handle = await ctx.sessionPersistence.open(id, "read");
    const initial = await handle.read();
    const session = createDshSession(
      ctx, handle.header.id,
      handle.header,
      initial.events,
      handle.inheritedEventCount ?? SessionLogOffset(0),
      initial.eventState,
    );
    serializeHistoryPage(session.deriveMessages().slice(-30), 0, turns);
    const durationMs = performance.now() - start;
    await handle.close();
    return { durationMs, metrics: { messages: Math.min(30, turns * 2) } };
  } finally {
    await ctx.fiber.dispose();
  }
}

function openCase(id, scale, turns, measures, samples) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => rootDir(basePath, turns),
    async run(basePath) {
      return await openDshSession(basePath, turns);
    },
  };
}

async function* navigateDshHistory(basePath) {
  const { paginate } = await import(pathToFileURL(join(dshRoot,
    "packages/api/session-controller/src/history.ts")).href);
  const ctx = new Context();
  await ctx.plugin(JsonlPersistence, { root: rootDir(basePath, LARGE_TURNS) });
  try {
    const handle = await ctx.sessionPersistence.open(brandString(SESSION_ID), "read");
    try {
      const initial = await handle.read();
      const session = createDshSession(ctx, handle.header.id, handle.header, initial.events,
        handle.inheritedEventCount ?? SessionLogOffset(0), initial.eventState);
      const events = session.snapshotEvents();
      const cursor = events.at(-1)?.seq ?? -1;
      let before;
      while (true) {
        const page = paginate(events, before, 500, cursor, { minMessages: 50, minTurns: 2 });
        const rows = [];
        for (const event of page.events) {
          const message = event.type === "user/message" ? event.data
            : event.type === "assistant/message" ? event.data.message : undefined;
          if (message) rows.push({ role: message.role, text: message.content
            .filter((part) => part.type === "text").map((part) => part.text).join("") });
        }
        yield rows;
        if (!page.hasMore) return;
        const next = page.events[0]?.seq;
        if (next === undefined || next === before) throw new Error("DSH history cursor did not advance");
        before = next;
      }
    } finally { await handle.close(); }
  } finally { await ctx.fiber.dispose(); }
}

function repeatToLength(seed, targetLength) {
  if (seed.length >= targetLength) return seed.slice(0, targetLength);
  return seed.repeat(Math.ceil(targetLength / seed.length)).slice(0, targetLength);
}

const STEP_TIERS = {
  "12": { key: "12", turns: 12, assistantChars: 300, toolResultChars: 1_500 },
  "120": { key: "120", turns: 120, assistantChars: 300, toolResultChars: 1_500 },
};

async function seedDshStepSession(basePath, spec) {
  const root = rootDir(basePath, spec.key);
  mkdirSync(root, { recursive: true });
  const ctx = new Context();
  await ctx.plugin(JsonlPersistence, { root, compression: "zstd" });
  try {
    const id = brandString(SESSION_ID);
    const session = createDshSession(ctx, id);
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
    let segmentSurfaceSeqs = [];
    for (let index = 0; index < spec.turns; index++) {
      const turn = index + 1;
      const callId = brandString(`call_seed_${String(index)}`);
      const args = JSON.stringify({
        path: `packages/pkg-${String(index % 10)}/src/index.ts`,
        turn: index,
      });
      session.append("turn/start", { turn });
      session.append("step/start", { turn, step: 1 });
      const userEvt = session.append(
        "user/message",
        {
          id: `user-${String(turn)}`,
          role: "user",
          content: [
            {
              type: "text",
              text: `Turn ${String(index)}: verify agent step transition and context serialization.`,
            },
          ],
          source: { kind: "user" },
        },
        { surfaceOp: "append" },
      );
      const asstEvt = session.append(
        "assistant/message",
        {
          turn,
          step: 1,
          message: {
            id: `assistant-${String(turn)}`,
            role: "assistant",
            provider: "bench",
            model: "bench",
            content: [
              { type: "text", text: `[${String(index)}] ${assistantTemplate}` },
              { type: "tool-call", id: callId, name: "read_file", arguments: args },
            ],
            source: { kind: "model", provider: "bench", model: "bench" },
          },
          stream: [{ t: 0, event: { type: "text-delta", text: assistantTemplate } }],
        },
        { surfaceOp: "append" },
      );
      session.append("tool/call", { turn, step: 1, callId, name: "read_file", arguments: args });
      const toolEvt = session.append(
        "tool/result",
        {
          turn,
          step: 1,
          message: {
            id: `tool-${String(turn)}`,
            role: "tool",
            toolCallId: callId,
            isError: false,
            source: { kind: "tool", callId },
            content: [{ type: "text", text: `[${String(index)}] ${toolResultTemplate}` }],
          },
        },
        { surfaceOp: "append" },
      );
      segmentSurfaceSeqs.push(userEvt.seq, asstEvt.seq, toolEvt.seq);
      session.append("step/end", { turn, step: 1 });
      session.append("turn/end", { turn, reason: "completed" });
      if (
        spec.compactEveryTurns &&
        (index + 1) % spec.compactEveryTurns === 0 &&
        index + 1 < spec.turns &&
        segmentSurfaceSeqs.length > 0
      ) {
        const compactionId = brandString(`cmp_seed_${String(index)}`);
        const startSeq = segmentSurfaceSeqs[0];
        const endSeq = segmentSurfaceSeqs[segmentSurfaceSeqs.length - 1];
        session.append("compaction/start", { compactionId, turn: null });
        session.append("compaction/summary", {
          compactionId,
          summary: [{ type: "text", text: summaryTemplate }],
          shadowedRange: { start: startSeq, end: endSeq },
          shadowedSeqs: [...segmentSurfaceSeqs],
          shadowedTokenCount: 800_000,
          provider: "bench",
          model: "bench",
        });
        session.append(
          "user/message",
          {
            id: `cmp_msg_${String(index)}`,
            role: "user",
            content: [
              {
                type: "text",
                text: `<compacted-summary>\n${summaryTemplate}\n</compacted-summary>`,
              },
            ],
            source: { kind: "compaction", compactionId },
          },
          {
            surfaceOp: { op: "replace", startSeq, endSeq },
            sourceEventSeqs: [...segmentSurfaceSeqs],
          },
        );
        session.append("compaction/end", { compactionId, turn: null });
        segmentSurfaceSeqs = [];
      }
    }
    const handle = await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: 1_700_000_000_000,
      isSeeded: false,
    });
    const events = session.snapshotEvents();
    if (events.length > 0) {
      await handle.append(events);
    } else {
      await handle.flush();
    }
    await handle.close();
  } finally {
    await ctx.fiber.dispose();
  }
}

let dshMockServerPromise;
let dshMultiServerPromise;

function getDshMockServer() {
  dshMockServerPromise ??= startMockOpenAiServer({ model: "test-model", toolName: "noop_tool" });
  return dshMockServerPromise;
}

function getDshMultiServer() {
  dshMultiServerPromise ??= startOutOfProcessMockOpenAiServer({
    model: "test-model",
    toolName: "noop_tool",
  });
  return dshMultiServerPromise;
}

async function seedDshMultiSession(basePath) {
  const root = rootDir(basePath, "multi");
  mkdirSync(root, { recursive: true });
  const ctx = new Context();
  await ctx.plugin(JsonlPersistence, { root, compression: "zstd" });
  try {
    for (let s = 0; s < MULTI_SESSION_MAX_SESSIONS; s++) {
      const id = brandString(sessionIdFor(s));
      const session = createDshSession(ctx, id);
      for (let index = 0; index < MULTI_SESSION_SEED_TURNS; index++) {
        const turn = index + 1;
        session.append("turn/start", { turn });
        session.append("step/start", { turn, step: 1 });
        session.append(
          "user/message",
          {
            id: `user-${String(turn)}`,
            role: "user",
            content: [{ type: "text", text: userTurnText(index) }],
            source: { kind: "user" },
          },
          { surfaceOp: "append" },
        );
        session.append(
          "assistant/message",
          {
            turn,
            step: 1,
            message: {
              id: `asst-${String(turn)}`,
              role: "assistant",
              content: [{ type: "text", text: assistantTurnText(index) }],
              provider: "bench",
              model: "bench",
              source: { kind: "model", provider: "bench", model: "bench" },
            },
            stream: [{ t: 0, event: { type: "text-delta", text: assistantTurnText(index) } }],
          },
          { surfaceOp: "append" },
        );
        session.append("step/end", { turn, step: 1 });
        session.append("turn/end", { turn, reason: "completed" });
      }
      const handle = await ctx.sessionPersistence.create(
        { version: SESSION_FORMAT_VERSION, id, createdAt: 1_700_000_000_000, isSeeded: false },
        {},
      );
      await handle.append(session.snapshotEvents());
      await handle.flush();
      await handle.close();
    }
  } finally {
    await ctx.fiber.dispose();
  }
}

async function runDshMultiSession(basePath, spec) {
  const [
    llmMod,
    llmPiAiMod,
    sessionMod,
    sessionProjMod,
    sysPromptMod,
    toolsMod,
    nativeExecMod,
    agentMod,
    agentLoopMod,
  ] = await Promise.all([
    import(pathToFileURL(join(dshRoot, "packages/llm/llm/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/llm/llm-pi-ai/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/session-store/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/session/session-projection/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/system-prompt/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/tools/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/tool-registry-native/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/agent/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/agent-loop/lib/index.js")).href),
  ]);

  const server = await getDshMultiServer();
  const workRoot = mkdtempSync(join(tmpdir(), "bench-dsh-multi-"));
  cpSync(rootDir(basePath, "multi"), workRoot, { recursive: true });
  seedMultiSessionWorkDir(workRoot);
  await server.reset({
    model: "test-model",
    toolSequence: [
      { name: "read", arguments: JSON.stringify({ file_path: join(workRoot, "seed.txt") }), expectedOutputIncludes: "value_23 = 46" },
      { name: "write", arguments: JSON.stringify({ file_path: join(workRoot, "out-{{sessionId}}.txt"), content: "turn {{turn}} for {{sessionId}}\n" }) },
      { name: "bash", arguments: JSON.stringify({ command: "cat out-{{sessionId}}.txt", description: "Verify saved benchmark output" }), expectedOutputIncludes: "turn 1 for {{sessionId}}" },
    ],
    streamChunks: spec.streamChunks,
  });

  const ctx = new Context();
  try {
    await ctx.plugin(llmMod.default);
    await ctx.plugin(sessionMod.default);
    await ctx.plugin(PersistedSessionDataService);
    await ctx.plugin(sessionProjMod.default);
    await ctx.plugin(JsonlPersistence, { root: workRoot, compression: "zstd" });
    await ctx.plugin(sysPromptMod.default, { personaPrefix: MULTI_SESSION_SYSTEM_PROMPT });
    await ctx.plugin(toolsMod.default);
    await ctx.plugin(nativeExecMod);
    await ctx.plugin(agentMod.default);
    await ctx.plugin(agentLoopMod.default, { agents: [] });
    process.env.DSH_BENCH_API_KEY = "test-key";
    await ctx.plugin(llmPiAiMod, {
      providers: {
        local: {
          api: "openai-completions",
          baseURL: server.baseUrl,
          apiKeyEnv: "DSH_BENCH_API_KEY",
          models: [{ id: "test-model", name: "Test", contextWindow: 2_000_000, maxTokens: 4096 }],
        },
      },
    });
    for (const [path, config] of [
      ["fs/fs-local", { cwd: workRoot }],
      ["session/working-directory", { defaultDirectory: workRoot }],
      ["subprocess/subprocess-local"],
      ["shell/shell-env"],
      ["shell/bash-local", { cwd: workRoot, timeoutMs: 30_000 }],
      ["fs/tool-fs", { read: true, write: true, edit: false, applyPatch: false, readImage: false }],
      ["shell/tool-bash", { enableRunInBackground: false }],
    ]) {
      const plugin = await import(pathToFileURL(join(dshRoot, "packages", path, "lib/index.js")).href);
      await ctx.plugin(plugin.default ?? plugin, config);
    }

    const handles = await Promise.all(
      Array.from({ length: spec.sessions }, async (_, index) => {
        const id = sessionIdFor(index);
        const handle = await ctx.agents.resume({
          resumeSessionId: brandString(id),
          agentOptions: { provider: "local", model: "test-model" },
        });
        return { id, handle };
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
        handles.map(async ({ id, handle }, index) => {
          await waitForArrival(index);
          for (let t = 0; t < spec.turnsPerSession; t++) {
            handle.agent.followup(
              llmMod.createUserMessage({
                content: [{ type: "text", text: multiSessionPrompt(id, t) }],
                source: { kind: "user" },
              }),
            );
            await handle.agent.whenIdle();
          }
        }),
      );
      durationMs = performance.now() - startMs;
      ({ loopDelayP99Ms, loopDelayMaxMs } = loopMonitor.stop());
    } finally {
      await Promise.all(handles.map(({ handle }) => handle.dispose()));
    }
    const stats = await server.stats();
    validateMultiSessionFiles(workRoot, Array.from({ length: spec.sessions }, (_, index) => sessionIdFor(index)));
    return summarizeMultiSession({
      durationMs,
      sessions: spec.sessions,
      turnsPerSession: spec.turnsPerSession,
      stats,
      loopDelayP99Ms,
      loopDelayMaxMs,
    });
  } finally {
    await ctx.fiber.dispose();
    rmSync(workRoot, { recursive: true, force: true });
  }
}

async function runDshStepTransition(basePath, key) {
  const [
    llmMod,
    llmPiAiMod,
    sessionMod,
    sessionProjMod,
    sysPromptMod,
    toolsMod,
    nativeRegistryMod,
    agentMod,
    agentLoopMod,
  ] = await Promise.all([
    import(pathToFileURL(join(dshRoot, "packages/llm/llm/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/llm/llm-pi-ai/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/session-store/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/session/session-projection/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/system-prompt/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/tools/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/tool-registry-native/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/agent/lib/index.js")).href),
    import(pathToFileURL(join(dshRoot, "packages/core/agent-loop/lib/index.js")).href),
  ]);

  const server = await getDshMockServer();
  server.reset({ model: "test-model", toolName: "read_bench_file", toolArguments: JSON.stringify({ path: "seed.txt" }), expectedOutputIncludes: "value_23 = 46", expectedHistoryText: `Turn ${key === "120" ? "119" : "11"}: verify agent step transition and context serialization.` });

  const workRoot = mkdtempSync(join(tmpdir(), "bench-dsh-step-"));
  seedMultiSessionWorkDir(workRoot);
  cpSync(rootDir(basePath, key), workRoot, { recursive: true });

  const ctx = new Context();
  let handle;
  try {
    await ctx.plugin(llmMod.default);
    await ctx.plugin(sessionMod.default);
    await ctx.plugin(PersistedSessionDataService);
    await ctx.plugin(sessionProjMod.default);
    await ctx.plugin(JsonlPersistence, { root: workRoot, compression: "zstd" });
    await ctx.plugin(sysPromptMod.default);
    await ctx.plugin(toolsMod.default);
    await ctx.plugin(nativeRegistryMod);
    await ctx.plugin(agentMod.default);
    await ctx.plugin(agentLoopMod.default, { agents: [] });
    process.env.DSH_BENCH_API_KEY = "test-key";
    await ctx.plugin(llmPiAiMod, {
      providers: {
        local: {
          api: "openai-completions",
          baseURL: server.baseUrl,
          apiKeyEnv: "DSH_BENCH_API_KEY",
          models: [{ id: "test-model", name: "Test", contextWindow: 200_000, maxTokens: 4096 }],
        },
      },
    });

    ctx.tools.register(
      toolsMod.defineTool({
        name: "read_bench_file",
        description: "Read a workspace file.",
        parameters: { path: { type: "string" } },
        output: {
          schema: { type: "object", properties: { output: { type: "string" } }, additionalProperties: false },
          render: (_args, v) => [{ type: "text", text: JSON.stringify(v) }],
        },
        async execute() {
          return { output: await readFile(join(workRoot, "seed.txt"), "utf8") };
        },
      }),
    );

    const sessionId = brandString(SESSION_ID);
    handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: "local", model: "test-model" },
    });
    handle.agent.followup(
      llmMod.createUserMessage({
        content: [{ type: "text", text: "Read seed.txt and summarize the exported values." }],
        source: { kind: "user" },
      }),
    );
    await handle.agent.whenIdle();
    return { durationMs: server.transitionMs() };
  } finally {
    if (handle) await handle.dispose();
    await ctx.fiber.dispose();
    rmSync(workRoot, { recursive: true, force: true });
  }
}
function buildDefinition() {
  if (scenario === "history-page") {
    return {
      async seed(basePath) {
        await seedDshSession(basePath, LARGE_TURNS);
      },
      cases: historyNavigationCases(navigateDshHistory,
        "native persistence restore → session-controller paginate (50 messages, 2 turns minimum, 500 message cap)",
        (basePath) => rootDir(basePath, LARGE_TURNS)),
    };
  }
  if (scenario === "agent-step") {
    return {
      async seed(basePath) {
        await seedDshStepSession(basePath, STEP_TIERS["12"]);
        await seedDshStepSession(basePath, STEP_TIERS["120"]);
      },
      cases: [
        {
          id: "step-12-turn",
          scale: "step-12-turn",
          measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => rootDir(basePath, STEP_TIERS["12"].key),
          run: (basePath) => runDshStepTransition(basePath, STEP_TIERS["12"].key),
        },
        {
          id: "step-120-turn",
          scale: "step-120-turn",
          measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => rootDir(basePath, STEP_TIERS["120"].key),
          run: (basePath) => runDshStepTransition(basePath, STEP_TIERS["120"].key),
        },
      ],
    };
  }
  if (scenario === "multi-session") {
    return {
      async seed(basePath) {
        await seedDshMultiSession(basePath);
      },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        id: spec.id,
        scale: spec.scale,
        measures: spec.measures,
        samples: spec.samples,
        isolate: true,
        storagePath: (basePath) => rootDir(basePath, "multi"),
        run: (basePath) => runDshMultiSession(basePath, spec),
      })),
    };
  }
  return {
    async seed(basePath) {
      await seedDshSession(basePath, 0);
      await seedDshSession(basePath, TURNS);
      await seedDshSession(basePath, LARGE_TURNS);
    },
    cases: [
      openCase("open-empty-session", "empty", 0, "打开空会话（Cordis + JSONL zstd）", 10),
      openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
      openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),
    ],
  };
}

await runAdapterMain(import.meta.url, buildDefinition(), async () => {
  if (dshMockServerPromise) {
    const s = await dshMockServerPromise;
    await s.close();
  }
  if (dshMultiServerPromise) {
    const s = await dshMultiServerPromise;
    await s.close();
  }
});
