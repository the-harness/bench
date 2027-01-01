import { serializeHistoryPage } from "../../session-open/validation.ts";
import { historyNavigationCases } from "../../history-page/navigation.ts";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import {
  MULTI_SESSION_CASES,
  MULTI_SESSION_SEED_TURNS,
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
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";

const { SessionManager } = await import(
  pathToFileURL(process.env.OMP_ENTRY).href
);

const scenario = process.env.BENCH_SCENARIO ?? "session-open";

async function seedOmpSession(filePath, turns) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const manager = SessionManager.create(dir, dir);
  if (turns === 0) await manager.ensureOnDisk();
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
  await manager.flush();
  await manager.close();
  const createdFile = manager.getSessionFile();
  if (!createdFile) throw new Error("OMP SessionManager.create did not produce a session file");
  if (createdFile !== filePath) {
    nodeFs.renameSync(createdFile, filePath);
  }
}

import * as nodeFs from "node:fs";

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
    async run(basePath) {
      const start = performance.now();
      const manager = await SessionManager.open(sessionFile(basePath, turns));
      const messages = manager.buildSessionContext().messages;
      serializeHistoryPage(messages.slice(-30), 0, turns);
      const durationMs = performance.now() - start;
      await manager.close();
      return { durationMs, metrics: { messages: Math.min(30, turns * 2) } };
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

async function seedOmpStepSession(filePath, spec) {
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
  }
  await manager.flush();
  await manager.close();
  const createdFile = manager.getSessionFile();
  if (!createdFile) throw new Error("OMP SessionManager.create did not produce a session file");
  if (createdFile !== filePath) {
    nodeFs.renameSync(createdFile, filePath);
  }
}

function buildDefinition() {
  if (scenario === "history-page") {
    return {
      async seed(basePath) {
        await seedOmpSession(sessionFile(basePath, LARGE_TURNS), LARGE_TURNS);
      },
      cases: historyNavigationCases(
        async function* (basePath) {
          const manager = await SessionManager.open(sessionFile(basePath, LARGE_TURNS));
          try {
            const entries = manager.getBranch();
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
          } finally {
            await manager.close();
          }
        },
        "SessionManager.open → getBranch（原生 TUI 初始历史，全量一次加载）",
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

    const runOmpStepTransition = async (basePath, key) => {
      const { createAgentSession, Settings, ModelRegistry, AuthStorage } = await import(
        pathToFileURL(join(dirname(dirname(process.env.OMP_ENTRY)), "index.ts")).href
      );

      const server = await getMockServer();
      server.reset({
        model: "mock-model",
        toolName: "read",
        toolArguments: JSON.stringify({ path: "seed.txt" }),
        expectedOutputIncludes: "value_23 = 46",
        expectedHistoryText: [0, STEP_TIERS[key].turns - 1].map(
          (index) => `Turn ${index}: verify agent step transition and context serialization.`,
        ),
      });

      const workDir = mkdtempSync(join(tmpdir(), "bench-omp-step-"));
      seedMultiSessionWorkDir(workDir);
      const agentDir = join(workDir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const workFile = join(workDir, "session.jsonl");
      copyFileSync(sessionFile(basePath, key), workFile);

      const authStorage = await AuthStorage.create(":memory:");
      const settings = Settings.isolated();
      const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"), { settings });
      modelRegistry.registerProvider("local", {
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
      const model = modelRegistry.find("local", "mock-model");
      if (!model) throw new Error("OMP mock model registration failed");

      const sessionManager = await SessionManager.open(workFile, workDir);
      sessionManager.setCwdWithoutRelocation(workDir);
      const { session } = await createAgentSession({
        cwd: workDir,
        agentDir,
        model,
        thinkingLevel: "off",
        modelRegistry,
        authStorage,
        settings,
        sessionManager,
      });

      try {
        await session.prompt("Read seed.txt and summarize the exported values.");
        return { durationMs: server.transitionMs() };
      } finally {
        await session.dispose();
        authStorage.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    return {
      async seed(basePath) {
        await seedOmpStepSession(sessionFile(basePath, STEP_TIERS["12"].key), STEP_TIERS["12"]);
        await seedOmpStepSession(sessionFile(basePath, STEP_TIERS["120"].key), STEP_TIERS["120"]);
      },
      cases: [
        {
          id: "step-12-turn",
          scale: "step-12-turn",
          measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => sessionFile(basePath, STEP_TIERS["12"].key),
          run: (basePath) => runOmpStepTransition(basePath, STEP_TIERS["12"].key),
        },
        {
          id: "step-120-turn",
          scale: "step-120-turn",
          measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => sessionFile(basePath, STEP_TIERS["120"].key),
          run: (basePath) => runOmpStepTransition(basePath, STEP_TIERS["120"].key),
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

    const runOmpMultiSession = async (basePath, spec) => {
      const { createAgentSession, Settings, ModelRegistry, AuthStorage } = await import(
        pathToFileURL(join(dirname(dirname(process.env.OMP_ENTRY)), "index.ts")).href
      );

      const server = await getMultiServer();
      await server.reset({
        model: "mock-model",
        toolSequence: multiSessionToolSequence(),
        streamChunks: spec.streamChunks,
        expectedHistoryText: [
          userTurnText(0), assistantTurnText(0),
          userTurnText(MULTI_SESSION_SEED_TURNS - 1), assistantTurnText(MULTI_SESSION_SEED_TURNS - 1),
        ],
      });

      const workDir = mkdtempSync(join(tmpdir(), "bench-omp-multi-"));
      seedMultiSessionWorkDir(workDir);
      const agentDir = join(workDir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const seededFile = sessionFile(basePath, "multi-seed");

      const authStorage = await AuthStorage.create(":memory:");
      const settings = Settings.isolated();
      const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"), { settings });
      modelRegistry.registerProvider("local", {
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
      const model = modelRegistry.find("local", "mock-model");
      if (!model) throw new Error("OMP mock model registration failed");

      const prepared = await Promise.all(
        Array.from({ length: spec.sessions }, async (_, index) => {
          const id = sessionIdFor(index);
          const workFile = join(workDir, `${id}.jsonl`);
          const sessionManager = await SessionManager.forkFrom(seededFile, workDir, workDir, undefined, {
            sessionId: id,
            sessionFile: workFile,
          });
          if (sessionManager.getSessionId() !== id) throw new Error(`Unexpected native session identity for ${id}`);
          serializeHistoryPage(sessionManager.buildSessionContext().messages, 0, MULTI_SESSION_SEED_TURNS, MULTI_SESSION_SEED_TURNS * 2);
          const { session } = await createAgentSession({
            agentId: id,
            providerSessionId: id,
            cwd: workDir,
            agentDir,
            model,
            thinkingLevel: "off",
            modelRegistry,
            authStorage,
            settings,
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
        validateMultiSessionFiles(workDir, prepared.map(({ id }) => id));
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
          await session.dispose();
        }
        authStorage.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    };

    return {
      async seed(basePath) {
        await seedOmpSession(sessionFile(basePath, "multi-seed"), MULTI_SESSION_SEED_TURNS);
      },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        id: spec.id,
        scale: spec.scale,
        measures: spec.measures,
        samples: spec.samples,
        isolate: true,
        run: (basePath) => runOmpMultiSession(basePath, spec),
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
    async seed(basePath) {
      await seedOmpSession(sessionFile(basePath, 0), 0);
      await seedOmpSession(sessionFile(basePath, TURNS), TURNS);
      await seedOmpSession(sessionFile(basePath, LARGE_TURNS), LARGE_TURNS);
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
