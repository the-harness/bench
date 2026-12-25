import { serializeHistoryPage } from "../../session-open/validation.ts";
import { historyNavigationCases } from "../../history-page/navigation.ts";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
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
import {
  assistantTurnText,
  LARGE_TURNS,
  SESSION_ID,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const { SessionManager, CURRENT_SESSION_VERSION } = await import(
  pathToFileURL(process.env.PI_ENTRY).href
);
const { convertToLlm } = await import(
  pathToFileURL(join(dirname(process.env.PI_ENTRY), "messages.js")).href
);

const scenario = process.env.BENCH_SCENARIO ?? "session-open";

function seedPiSession(filePath, turns) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  if (turns === 0) {
    const header = {
      type: "session",
      version: CURRENT_SESSION_VERSION ?? 3,
      id: `${SESSION_ID}-0`,
      timestamp: new Date(1_700_000_000_000).toISOString(),
      cwd: dir,
    };
    writeFileSync(filePath, `${JSON.stringify(header)}\n`);
    return;
  }
  const manager = SessionManager.create(dir, dir);
  const baseTime = 1_700_000_000_000;
  for (let index = 0; index < turns; index++) {
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: userTurnText(index) }],
      timestamp: baseTime + index * 2,
    });
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: assistantTurnText(index) }],
      api: "anthropic-messages",
      provider: "bench",
      model: "bench",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: baseTime + index * 2 + 1,
    });
  }
  const createdFile = manager.getSessionFile();
  if (!createdFile) throw new Error("pi SessionManager.create did not produce a session file");
  if (createdFile !== filePath) {
    // Rename to predictable path for --case runs.
    writeFileSync(filePath, "");
    const fs = awaitModuleFs();
    fs.renameSync(createdFile, filePath);
  }
}

import * as nodeFs from "node:fs";
function awaitModuleFs() {
  return nodeFs;
}

function sessionFile(basePath, turns) {
  return join(`${basePath}-${String(turns)}`, "session.jsonl");
}

function openCase(id, scale, turns, measures, samples) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => sessionFile(basePath, turns),
    run(basePath) {
      const start = performance.now();
      const manager = SessionManager.open(sessionFile(basePath, turns));
      const messages = manager.buildSessionContext().messages;
      serializeHistoryPage(messages.slice(-30), 0, turns);
      return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
    },
  };
}

function repeatToLength(seed, targetLength) {
  if (seed.length >= targetLength) return seed.slice(0, targetLength);
  return seed.repeat(Math.ceil(targetLength / seed.length)).slice(0, targetLength);
}

const STEP_TIERS = {
  "12": { key: "12", turns: 12, assistantChars: 300, toolResultChars: 1_500 },
  "120": { key: "120", turns: 120, assistantChars: 300, toolResultChars: 1_500 },
};

function seedPiStepSession(filePath, spec) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const manager = SessionManager.create(dir, dir);
  const baseTime = 1_700_000_000_000;
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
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
    const toolCallId = `call_seed_${String(index)}`;
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: `Turn ${String(index)}: verify agent step transition and context serialization.` }],
      timestamp: baseTime + index * 3,
    });
    manager.appendMessage({
      role: "assistant",
      content: [
        { type: "text", text: `[${String(index)}] ${assistantTemplate}` },
        {
          type: "toolCall",
          id: toolCallId,
          name: "read_file",
          arguments: { path: `packages/pkg-${String(index % 10)}/src/index.ts`, turn: index },
        },
      ],
      api: "anthropic-messages",
      provider: "bench",
      model: "bench",
      usage,
      stopReason: "toolUse",
      timestamp: baseTime + index * 3 + 1,
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName: "read_file",
      content: [{ type: "text", text: `[${String(index)}] ${toolResultTemplate}` }],
      isError: false,
      timestamp: baseTime + index * 3 + 2,
    });
    if (
      spec.compactEveryTurns &&
      (index + 1) % spec.compactEveryTurns === 0 &&
      index + 1 < spec.turns
    ) {
      manager.appendCompaction(summaryTemplate, null, 800_000);
    }
  }
  const createdFile = manager.getSessionFile();
  if (!createdFile) throw new Error("pi SessionManager.create did not produce a session file");
  if (createdFile !== filePath) {
    writeFileSync(filePath, "");
    nodeFs.renameSync(createdFile, filePath);
  }
}

function buildDefinition() {
  if (scenario === "history-page") {
    return {
      seed(basePath) {
        seedPiSession(sessionFile(basePath, LARGE_TURNS), LARGE_TURNS);
      },
      cases: historyNavigationCases(
        async function* (basePath) {
          const manager = SessionManager.open(sessionFile(basePath, LARGE_TURNS));
          const entries = manager.buildContextEntries();
          yield entries.flatMap((entry) => {
            if (entry.type !== "message") return [];
            const message = entry.message;
            if (message.role !== "user" && message.role !== "assistant") return [];
            return [{
              role: message.role,
              text: typeof message.content === "string"
                ? message.content
                : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""),
            }];
          });
        },
        "SessionManager.open → buildContextEntries（原生 TUI 初始历史，全量一次加载）",
        (basePath) => sessionFile(basePath, LARGE_TURNS),
      ),
    };
  }
  if (scenario === "agent-step") {
    let mockServerPromise;
    const getMockServer = () => {
      mockServerPromise ??= startMockOpenAiServer({ model: "mock-model", toolName: "noop_tool" });
      return mockServerPromise;
    };

    const runPiStepTransition = async (basePath, key) => {
      const coreDir = dirname(process.env.PI_ENTRY);
      const distDir = dirname(coreDir);
      const {
        ModelRuntime,
        SettingsManager,
        DefaultResourceLoader,
        createAgentSession,
      } = await import(pathToFileURL(join(distDir, "index.js")).href);
      const { AuthStorage } = await import(pathToFileURL(join(coreDir, "auth-storage.js")).href);

      const server = await getMockServer();
      server.reset({ model: "mock-model", toolName: "read", toolArguments: JSON.stringify({ path: "seed.txt" }), expectedOutputIncludes: "value_23 = 46" });

      const workDir = mkdtempSync(join(tmpdir(), "bench-pi-step-"));
      seedMultiSessionWorkDir(workDir);
      const agentDir = join(workDir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const workFile = join(workDir, "session.jsonl");
      copyFileSync(sessionFile(basePath, key), workFile);

      const modelRuntime = await ModelRuntime.create({
        credentials: AuthStorage.inMemory(),
        modelsPath: null,
        refreshOnCreate: false,
      });
      modelRuntime.registerProvider("local", {
        api: "openai-completions",
        baseUrl: server.baseUrl,
        apiKey: "test-key",
        models: [
          {
            id: "mock-model",
            name: "mock-model",
            api: "openai-completions",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 4096,
          },
        ],
      });
      await modelRuntime.refresh({ allowNetwork: false, providers: ["local"] });
      const model = modelRuntime.getModel("local", "mock-model");

      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd: workDir,
        agentDir,
        settingsManager,
      });
      await resourceLoader.reload();

      const sessionManager = SessionManager.open(workFile, workDir, workDir);
      const { session } = await createAgentSession({
        cwd: workDir,
        agentDir,
        model,
        thinkingLevel: "off",
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
      });

      try {
        await session.prompt("Read seed.txt and summarize the exported values.");
        return { durationMs: server.transitionMs() };
      } finally {
        session.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    return {
      seed(basePath) {
        seedPiStepSession(sessionFile(basePath, STEP_TIERS["12"].key), STEP_TIERS["12"]);
        seedPiStepSession(sessionFile(basePath, STEP_TIERS["120"].key), STEP_TIERS["120"]);
      },
      cases: [
        {
          id: "step-12-turn",
          scale: "step-12-turn",
          measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => sessionFile(basePath, STEP_TIERS["12"].key),
          run: (basePath) => runPiStepTransition(basePath, STEP_TIERS["12"].key),
        },
        {
          id: "step-120-turn",
          scale: "step-120-turn",
          measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => sessionFile(basePath, STEP_TIERS["120"].key),
          run: (basePath) => runPiStepTransition(basePath, STEP_TIERS["120"].key),
        },
      ],
      async cleanup() {
        if (mockServerPromise) {
          const s = await mockServerPromise;
          await s.close();
        }
      },
    };
  }
  if (scenario === "multi-session") {
    let multiServerPromise;
    const getMultiServer = () => {
      multiServerPromise ??= startOutOfProcessMockOpenAiServer({
        model: "mock-model",
        toolName: "noop_tool",
      });
      return multiServerPromise;
    };

    const runPiMultiSession = async (basePath, spec) => {
      const coreDir = dirname(process.env.PI_ENTRY);
      const distDir = dirname(coreDir);
      const {
        ModelRuntime,
        SettingsManager,
        DefaultResourceLoader,
        createAgentSession,
      } = await import(pathToFileURL(join(distDir, "index.js")).href);
      const { AuthStorage } = await import(pathToFileURL(join(coreDir, "auth-storage.js")).href);

      const server = await getMultiServer();
      await server.reset({
        model: "mock-model",
        toolSequence: multiSessionToolSequence(),
        streamChunks: spec.streamChunks,
      });

      const workDir = mkdtempSync(join(tmpdir(), "bench-pi-multi-"));
      seedMultiSessionWorkDir(workDir);
      const agentDir = join(workDir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const seededFile = sessionFile(basePath, "multi-seed");

      const modelRuntime = await ModelRuntime.create({
        credentials: AuthStorage.inMemory(),
        modelsPath: null,
        refreshOnCreate: false,
      });
      modelRuntime.registerProvider("local", {
        api: "openai-completions",
        baseUrl: server.baseUrl,
        apiKey: "test-key",
        models: [
          {
            id: "mock-model",
            name: "mock-model",
            api: "openai-completions",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 4096,
          },
        ],
      });
      await modelRuntime.refresh({ allowNetwork: false, providers: ["local"] });
      const model = modelRuntime.getModel("local", "mock-model");

      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd: workDir,
        agentDir,
        settingsManager,
      });
      await resourceLoader.reload();

      const prepared = await Promise.all(
        Array.from({ length: spec.sessions }, async (_, index) => {
          const id = sessionIdFor(index);
          const workFile = join(workDir, `${id}.jsonl`);
          copyFileSync(seededFile, workFile);
          const sessionManager = SessionManager.open(workFile, workDir, workDir);
          const { session } = await createAgentSession({
            cwd: workDir,
            agentDir,
            model,
            thinkingLevel: "off",
            modelRuntime,
            settingsManager,
            resourceLoader,
            sessionManager,
          });
          return { id, session };
        }),
      );

      try {
        const loopMonitor = startLoopDelayMonitor();
        const startMs = performance.now();
        const waitForArrival = multiSessionArrivalGate(spec.sessions);
        await Promise.all(
          prepared.map(async ({ id, session }, index) => {
            await waitForArrival(index);
            for (let t = 0; t < spec.turnsPerSession; t++) {
              await session.prompt(multiSessionPrompt(id, t));
            }
          }),
        );
        const durationMs = performance.now() - startMs;
        const { loopDelayP99Ms, loopDelayMaxMs } = loopMonitor.stop();
        const stats = await server.stats();
        validateMultiSessionFiles(workDir, Array.from({ length: spec.sessions }, (_, index) => sessionIdFor(index)));
        return summarizeMultiSession({
          durationMs,
          sessions: spec.sessions,
          turnsPerSession: spec.turnsPerSession,
          stats,
          loopDelayP99Ms,
          loopDelayMaxMs,
        });
      } finally {
        for (const { session } of prepared) {
          session.dispose();
        }
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    return {
      seed(basePath) {
        seedPiSession(sessionFile(basePath, "multi-seed"), MULTI_SESSION_SEED_TURNS);
      },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        id: spec.id,
        scale: spec.scale,
        measures: spec.measures,
        samples: spec.samples,
        isolate: true,
        run: (basePath) => runPiMultiSession(basePath, spec),
      })),
      async cleanup() {
        if (multiServerPromise) {
          const s = await multiServerPromise;
          await s.close();
        }
      },
    };
  }
  return {
    seed(basePath) {
      seedPiSession(sessionFile(basePath, 0), 0);
      seedPiSession(sessionFile(basePath, TURNS), TURNS);
      seedPiSession(sessionFile(basePath, LARGE_TURNS), LARGE_TURNS);
    },
    cases: [
      openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
      openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
      openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),
    ],
  };
}

const definition = buildDefinition();
await runAdapterMain(import.meta.url, definition, definition.cleanup);
