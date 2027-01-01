import { historyNavigationCases } from "../../history-page/navigation.ts";
import { serializeHistoryPage } from "../../session-open/validation.ts";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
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

const zcodeRoot = process.env.ZCODE_ROOT;
const { openStartupSqliteSessionStore } = await import(
  pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/storage/index.js")).href
);
const {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
} = await import(
  pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/contracts/dist/index.js")).href
);
const { createMessageHistory, hydrateMessageHistoryFromSession } = await import(
  pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/core/dist/index.js")).href
);
const { buildProviderRequestMessages } = await import(
  pathToFileURL(
    join(
      zcodeRoot,
      "apps/zcode-cli/packages/core/dist/runtime/helpers/provider-request-messages.js",
    ),
  ).href
);

const scenario = process.env.BENCH_SCENARIO ?? "session-open";

function dbFile(basePath, turns) {
  return join(`${basePath}-${String(turns)}`, "db.sqlite");
}

async function seedZcodeSession(basePath, turns) {
  const path = dbFile(basePath, turns);
  mkdirSync(dirname(path), { recursive: true });
  const store = await openStartupSqliteSessionStore({ dbPath: path });
  try {
    const sessionID = createSessionId(SESSION_ID);
    await store.createSession({
      id: sessionID,
      projectID: createProjectId("bench-project"),
      directory: "/workspace",
      slug: "bench",
      title: "Bench session",
      version: "bench",
    });
    const baseTime = 1_700_000_000_000;
    for (let index = 0; index < turns; index++) {
      const userId = createMessageId(`user-${String(index)}`);
      const asstId = createMessageId(`assistant-${String(index)}`);
      await store.saveMessage({
        id: userId,
        sessionID,
        role: "user",
        time: { created: baseTime + index * 2 },
        agent: "zcode-agent",
        model: { providerId: "bench", modelId: "bench" },
      });
      await store.savePart({
        id: createPartId(`user-part-${String(index)}`),
        sessionID,
        messageID: userId,
        type: "text",
        text: userTurnText(index),
      });
      await store.saveMessage({
        id: asstId,
        sessionID,
        role: "assistant",
        time: { created: baseTime + index * 2 + 1, completed: baseTime + index * 2 + 1 },
        parentID: userId,
        modelId: "bench",
        providerId: "bench",
        mode: "build",
        agent: "zcode-agent",
        path: { cwd: "/workspace", root: "/workspace" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await store.savePart({
        id: createPartId(`asst-part-${String(index)}`),
        sessionID,
        messageID: asstId,
        type: "text",
        text: assistantTurnText(index),
      });
    }
  } finally {
    store.close();
  }
}

async function openZcodeSession(basePath, turns) {
  const start = performance.now();
  const path = dbFile(basePath, turns);
  const store = await openStartupSqliteSessionStore({ dbPath: path });
  try {
    const sessionID = createSessionId(SESSION_ID);
    const session = await store.getSession(sessionID);
    if (!session) throw new Error("zcode session missing");
    const messages = await store.messages({ sessionID });
    const history = createMessageHistory();
    await hydrateMessageHistoryFromSession({ history, messages });
    serializeHistoryPage(history.borrowReadOnlyRuntimeEntries().slice(-30), 0, turns);
    return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
  } finally {
    store.close();
  }
}

function openCase(id, scale, turns, measures, samples) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => dbFile(basePath, turns),
    async run(basePath) {
      return await openZcodeSession(basePath, turns);
    },
  };
}

async function* navigateZcodeHistory(basePath) {
  const source = (path) => pathToFileURL(join(zcodeRoot, path)).href;
  const [{ ConversationTopicPublisher }, { loadPersistedConversationMaterialization, mergeColdConversationEvents }, { conversationWireSnapshot }, { PROTOCOL_V4_LIMITS }] = await Promise.all([
    import(source("apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.ts")),
    import(source("apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/cold-event-merge.ts")),
    import(source("apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/materialization/index.ts")),
    import(source("packages/shared/src/zcode-protocol-v4/index.ts")),
  ]);
  const store = await openStartupSqliteSessionStore({ dbPath: dbFile(basePath, LARGE_TURNS) });
  try {
    const sessionID = createSessionId(SESSION_ID);
    const materialization = await loadPersistedConversationMaterialization({
      sessionId: sessionID,
      memoryEvents: [],
      store,
    });
    if (materialization.messages.length !== LARGE_TURNS * 2) {
      throw new Error(`Zcode history fixture has ${materialization.messages.length} messages, expected ${LARGE_TURNS * 2}`);
    }
    const { events } = mergeColdConversationEvents({ ...materialization, sessionId: sessionID });
    const publisher = new ConversationTopicPublisher(sessionID, "bench-history");
    publisher.rehydrate(events);
    let rows = conversationWireSnapshot(publisher.getSnapshot()).rows.window;
    while (rows.length > 0) {
      yield rows.flatMap((row) =>
        row.kind === "userInput" ? [{ role: "user", text: row.text }] :
        row.kind === "assistantText" ? [{ role: "assistant", text: row.text }] : [],
      );
      const page = publisher.getRowsRange({
        beforeRowId: rows[0].rowId,
        limit: PROTOCOL_V4_LIMITS.snapshotTailWindowRows,
      }, "continuous");
      rows = page.rows;
    }
  } finally {
    store.close();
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

async function seedZcodeStepSession(basePath, spec) {
  const path = dbFile(basePath, spec.key);
  mkdirSync(dirname(path), { recursive: true });
  const store = await openStartupSqliteSessionStore({ dbPath: path });
  try {
    const sessionID = createSessionId(SESSION_ID);
    await store.createSession({
      id: sessionID,
      projectID: createProjectId("bench-project"),
      directory: "/workspace",
      slug: "bench",
      title: "Bench session",
      version: "bench",
    });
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
    const baseTime = 1_700_000_000_000;
    for (let index = 0; index < spec.turns; index++) {
      const userId = createMessageId(`user-${String(index)}`);
      const asstId = createMessageId(`assistant-${String(index)}`);
      const t0 = baseTime + index * 4;
      await store.saveMessage({
        id: userId,
        sessionID,
        role: "user",
        time: { created: t0 },
        agent: "zcode-agent",
        model: { providerId: "bench", modelId: "bench" },
      });
      await store.savePart({
        id: createPartId(`user-part-${String(index)}`),
        sessionID,
        messageID: userId,
        type: "text",
        text: `Turn ${String(index)}: verify agent step transition and context serialization.`,
      });
      await store.saveMessage({
        id: asstId,
        sessionID,
        role: "assistant",
        time: { created: t0 + 1, completed: t0 + 3 },
        parentID: userId,
        modelId: "bench",
        providerId: "bench",
        mode: "build",
        agent: "zcode-agent",
        path: { cwd: "/workspace", root: "/workspace" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      await store.savePart({
        id: createPartId(`asst-text-${String(index)}`),
        sessionID,
        messageID: asstId,
        type: "text",
        text: `[${String(index)}] ${assistantTemplate}`,
      });
      await store.savePart({
        id: createPartId(`asst-tool-${String(index)}`),
        sessionID,
        messageID: asstId,
        type: "tool",
        callID: `call_seed_${String(index)}`,
        tool: "read_file",
        state: {
          status: "completed",
          title: "read_file",
          input: { path: `packages/pkg-${String(index % 10)}/src/index.ts`, turn: index },
          output: `[${String(index)}] ${toolResultTemplate}`,
          metadata: { schemaVersion: 1 },
          time: { start: t0 + 2, end: t0 + 3 },
        },
      });
      if (
        spec.compactEveryTurns &&
        (index + 1) % spec.compactEveryTurns === 0 &&
        index + 1 < spec.turns
      ) {
        const compId = createMessageId(`compact-${String(index)}`);
        await store.saveMessage({
          id: compId,
          sessionID,
          role: "user",
          time: { created: t0 + 3 },
          agent: "zcode-agent",
          model: { providerId: "bench", modelId: "bench" },
          semantics: {
            origin: "agent_runtime",
            kind: "compact_summary",
            uiVisibility: "hidden",
            providerVisibility: "visible",
            transcriptVisibility: "hidden",
          },
        });
        await store.savePart({
          id: createPartId(`compact-text-${String(index)}`),
          sessionID,
          messageID: compId,
          type: "text",
          text: summaryTemplate,
        });
        await store.savePart({
          id: createPartId(`compact-boundary-${String(index)}`),
          sessionID,
          messageID: compId,
          type: "compaction",
          auto: true,
          trigger: "auto",
          phase: "post_compact",
          tail_start_id: asstId,
          compactBoundary: {
            boundaryId: `boundary-${String(index)}`,
            trigger: "auto",
            preCompactTokenCount: 800_000,
            postCompactTokenCount: 50_000,
            summarizedMessageCount: spec.compactEveryTurns * 2,
            lastSummarizedMessageId: asstId,
            summaryMessageIds: [compId],
            traceId: `trace-${String(index)}`,
          },
        });
      }
    }
  } finally {
    store.close();
  }
}

let zcodeMockServerPromise;
let zcodeMultiServerPromise;

function getZcodeMockServer() {
  zcodeMockServerPromise ??= startMockOpenAiServer({
    model: "local-model",
    toolName: "noop_tool",
  });
  return zcodeMockServerPromise;
}

function getZcodeMultiServer() {
  zcodeMultiServerPromise ??= startOutOfProcessMockOpenAiServer({
    model: "local-model",
    toolName: "noop_tool",
  });
  return zcodeMultiServerPromise;
}

async function seedZcodeMultiSession(basePath) {
  const path = dbFile(basePath, "multi");
  mkdirSync(dirname(path), { recursive: true });
  const store = await openStartupSqliteSessionStore({ dbPath: path });
  try {
    const baseTime = 1_700_000_000_000;
    for (let s = 0; s < MULTI_SESSION_MAX_SESSIONS; s++) {
      const idStr = sessionIdFor(s);
      const sessionID = createSessionId(idStr);
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("bench-project"),
        directory: "/workspace",
        slug: idStr,
        title: `Bench ${idStr}`,
        version: "bench",
      });
      for (let index = 0; index < MULTI_SESSION_SEED_TURNS; index++) {
        const userId = createMessageId(`${idStr}-u-${String(index)}`);
        const asstId = createMessageId(`${idStr}-a-${String(index)}`);
        await store.saveMessage({
          id: userId,
          sessionID,
          role: "user",
          time: { created: baseTime + index * 2 },
          agent: "zcode-agent",
          model: { providerId: "bench", modelId: "bench" },
        });
        await store.savePart({
          id: createPartId(`${idStr}-up-${String(index)}`),
          sessionID,
          messageID: userId,
          type: "text",
          text: userTurnText(index),
        });
        await store.saveMessage({
          id: asstId,
          sessionID,
          role: "assistant",
          time: { created: baseTime + index * 2 + 1, completed: baseTime + index * 2 + 1 },
          parentID: userId,
          modelId: "bench",
          providerId: "bench",
          mode: "build",
          agent: "zcode-agent",
          path: { cwd: "/workspace", root: "/workspace" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        });
        await store.savePart({
          id: createPartId(`${idStr}-ap-${String(index)}`),
          sessionID,
          messageID: asstId,
          type: "text",
          text: assistantTurnText(index),
        });
      }
    }
  } finally {
    store.close();
  }
}

async function runZcodeMultiSession(basePath, spec) {
  const [
    { AiSdkModelAdapter },
    { createInMemorySessionEventStore },
    { AgentRuntime },
    { ApiProviderModelRuntime },
    {
      ApiKeyAccessConfig,
      ModelConfig,
      ModelInputFormatConfig,
      ModelOptionSpecsConfig,
      ModelOutputFormatConfig,
      ModelPropertiesConfig,
      ProviderApiConfig,
      ProviderConfig,
      ProviderRegistry,
    },
  ] = await Promise.all([
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/model/index.js")).href),
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/storage/index.js")).href),
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/core/dist/index.js")).href),
    import(
      pathToFileURL(
        join(zcodeRoot, "apps/zcode-cli/packages/bootstrap/dist/app/provider-registry-model-runtime.js"),
      ).href
    ),
    import(pathToFileURL(join(zcodeRoot, "packages/provider/src/index.ts")).href),
  ]);

  const { createNodeFileSystemAdapter } = await import(
    pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/fs/index.js")).href
  );
  const { createNodeExecutionAdapter } = await import(
    pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/exec/index.js")).href
  );
  const server = await getZcodeMultiServer();
  await server.reset({
    model: "local-model",
    toolSequence: multiSessionToolSequence({ readName: "Read", writeName: "Write", bashName: "Bash" }).map((step) => {
      const args = JSON.parse(step.arguments);
      if (args.path !== undefined) {
        args.file_path = args.path;
        delete args.path;
      }
      return { ...step, arguments: JSON.stringify(args) };
    }),
    streamChunks: spec.streamChunks,
  });

  const workDir = mkdtempSync(join(tmpdir(), "bench-zcode-multi-"));
  seedMultiSessionWorkDir(workDir);
  const workDb = join(workDir, "zcode.sqlite");
  copyFileSync(dbFile(basePath, "multi"), workDb);

  const registry = new ProviderRegistry([
    {
      providerId: "local-openai",
      config: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: "test-key" }),
        api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: server.baseUrl }),
        builtinModelIds: ["local-model"],
        personalModelIds: [],
        enabled: true,
        visibility: "visible",
      }),
      models: [
        {
          modelId: "local-model",
          config: new ModelConfig({
            enabled: true,
            properties: new ModelPropertiesConfig({
              requiresMfjsToolSchema: false,
              contextWindow: 200_000,
              inputFormat: new ModelInputFormatConfig({
                supportsText: true,
                supportsImage: false,
                supportsVideo: false,
                supportsAudio: false,
                supportsPdf: false,
              }),
              outputFormat: new ModelOutputFormatConfig({ supportsText: true }),
              supportsToolCall: true,
              supportsJsonSchemaOutput: true,
              supportsNativeWebSearch: false,
              supportsMidConversationSystem: true,
            }),
            optionSpecs: new ModelOptionSpecsConfig({
              maxOutputTokens: { max: 32_000, map: '{"max_tokens": maxOutputTokens}' },
              reasoningLevel: { values: ["disabled"], map: "{}" },
            }),
          }),
        },
      ],
    },
  ]);

  const modelAdapter = new AiSdkModelAdapter({ env: {} });
  const modelRuntime = new ApiProviderModelRuntime({ registry, modelAdapter });
  modelRuntime.start();
  const store = await openStartupSqliteSessionStore({ dbPath: workDb });

  const prepared = await Promise.all(
    Array.from({ length: spec.sessions }, async (_, index) => {
      const id = sessionIdFor(index);
      await store.updateSession({ id: createSessionId(id), directory: workDir });
      const runtime = new AgentRuntime(
        createSessionId(id),
        {
          mode: "yolo",
          modelStreaming: "on",
          modelSelection: {
            providerId: "local-openai",
            modelId: "local-model",
            options: { reasoningLevel: "disabled" },
          },
          workingDirectory: workDir,
        },
        {
          eventStore: createInMemorySessionEventStore(),
          sessionStore: store,
          modelFactory: modelRuntime.modelFactory,
          fileSystemPort: createNodeFileSystemAdapter(),
          executionPort: createNodeExecutionAdapter({
            outputRootDir: join(workDir, "exec", id),
            bashOutputTempDir: workDir,
            processEnv: process.env,
          }),
        },
      );
      await runtime.resumeFromStore();
      return { id, runtime };
    }),
  );

  const loopMonitor = startLoopDelayMonitor();
  const startMs = performance.now();
  const waitForArrival = multiSessionArrivalGate(spec.sessions);
  try {
    await Promise.all(
      prepared.map(async ({ id, runtime }, index) => {
        await waitForArrival(index);
        for (let t = 0; t < spec.turnsPerSession; t++) {
          await runtime.executeTurn(multiSessionPrompt(id, t));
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
    await Promise.all(prepared.map(({ runtime }) => runtime.close()));
    modelRuntime.dispose();
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runZcodeStepContext(basePath, key) {
  const [
    { AiSdkModelAdapter },
    { createInMemorySessionEventStore },
    { AgentRuntime },
    { ApiProviderModelRuntime },
    {
      ApiKeyAccessConfig,
      ModelConfig,
      ModelInputFormatConfig,
      ModelOptionSpecsConfig,
      ModelOutputFormatConfig,
      ModelPropertiesConfig,
      ProviderApiConfig,
      ProviderConfig,
      ProviderRegistry,
    },
  ] = await Promise.all([
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/model/index.js")).href),
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/adapters/dist/storage/index.js")).href),
    import(pathToFileURL(join(zcodeRoot, "apps/zcode-cli/packages/core/dist/index.js")).href),
    import(
      pathToFileURL(
        join(zcodeRoot, "apps/zcode-cli/packages/bootstrap/dist/app/provider-registry-model-runtime.js"),
      ).href
    ),
    import(pathToFileURL(join(zcodeRoot, "packages/provider/src/index.ts")).href),
  ]);

  const server = await getZcodeMockServer();
  server.reset({ model: "local-model", toolName: "read_bench_file", toolArguments: JSON.stringify({ path: "seed.txt" }), expectedOutputIncludes: "value_23 = 46" });

  const workDir = mkdtempSync(join(tmpdir(), "bench-zcode-step-"));
  seedMultiSessionWorkDir(workDir);
  const workDb = join(workDir, "zcode.sqlite");
  copyFileSync(dbFile(basePath, key), workDb);

  const registry = new ProviderRegistry([
    {
      providerId: "local-openai",
      config: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: "test-key" }),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: server.baseUrl,
        }),
        builtinModelIds: ["local-model"],
        personalModelIds: [],
        enabled: true,
        visibility: "visible",
      }),
      models: [
        {
          modelId: "local-model",
          config: new ModelConfig({
            enabled: true,
            properties: new ModelPropertiesConfig({
              requiresMfjsToolSchema: false,
              contextWindow: 200_000,
              inputFormat: new ModelInputFormatConfig({
                supportsText: true,
                supportsImage: false,
                supportsVideo: false,
                supportsAudio: false,
                supportsPdf: false,
              }),
              outputFormat: new ModelOutputFormatConfig({ supportsText: true }),
              supportsToolCall: true,
              supportsJsonSchemaOutput: true,
              supportsNativeWebSearch: false,
              supportsMidConversationSystem: true,
            }),
            optionSpecs: new ModelOptionSpecsConfig({
              maxOutputTokens: { max: 32_000, map: '{"max_tokens": maxOutputTokens}' },
              reasoningLevel: { values: ["disabled"], map: "{}" },
            }),
          }),
        },
      ],
    },
  ]);

  const modelAdapter = new AiSdkModelAdapter({ env: {} });
  const modelRuntime = new ApiProviderModelRuntime({ registry, modelAdapter });
  modelRuntime.start();

  const store = await openStartupSqliteSessionStore({ dbPath: workDb });
  const sessionID = createSessionId(SESSION_ID);
  const runtime = new AgentRuntime(
    sessionID,
    {
      mode: "yolo",
      modelStreaming: "on",
      modelSelection: {
        providerId: "local-openai",
        modelId: "local-model",
        options: { reasoningLevel: "disabled" },
      },
      toolAllowlist: ["read_bench_file"],
    },
    {
      eventStore: createInMemorySessionEventStore(),
      sessionStore: store,
      modelFactory: modelRuntime.modelFactory,
    },
  );
  try {
    runtime.getToolRegistry().register({
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        additionalProperties: false,
      },
      metadata: {
        name: "read_bench_file",
        description: "Read a workspace file.",
        readOnly: true,
        destructive: false,
        concurrentSafe: true,
        needsApproval: false,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => ({ output: await readFile(join(workDir, "seed.txt"), "utf8") }),
    });
    runtime.invalidateToolCache();

    await runtime.resumeFromStore();
    await runtime.executeTurn("Read seed.txt and summarize the exported values.");
    return { durationMs: server.transitionMs() };
  } finally {
    store.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function buildDefinition() {
  if (scenario === "history-page") {
    return {
      async seed(basePath) {
        await seedZcodeSession(basePath, LARGE_TURNS);
      },
      cases: historyNavigationCases(
        navigateZcodeHistory,
        "SQLite cold materialization → v4 ConversationTopicPublisher.rehydrate → snapshot tail / rowsRange（原生 60 rows；不含 gateway、IPC 和 UI）",
        (basePath) => dbFile(basePath, LARGE_TURNS),
      ),
    };
  }
  if (scenario === "agent-step") {
    return {
      async seed(basePath) {
        await seedZcodeStepSession(basePath, STEP_TIERS["12"]);
        await seedZcodeStepSession(basePath, STEP_TIERS["120"]);
      },
      cases: [
        {
          id: "step-12-turn",
          scale: "step-12-turn",
          measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => dbFile(basePath, STEP_TIERS["12"].key),
          run: (basePath) => runZcodeStepContext(basePath, STEP_TIERS["12"].key),
        },
        {
          id: "step-120-turn",
          scale: "step-120-turn",
          measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
          samples: 5,
          storagePath: (basePath) => dbFile(basePath, STEP_TIERS["120"].key),
          run: (basePath) => runZcodeStepContext(basePath, STEP_TIERS["120"].key),
        },
      ],
    };
  }
  if (scenario === "multi-session") {
    return {
      async seed(basePath) {
        await seedZcodeMultiSession(basePath);
      },
      cases: MULTI_SESSION_CASES.map((spec) => ({
        id: spec.id,
        scale: spec.scale,
        measures: spec.measures,
        samples: spec.samples,
        isolate: true,
        storagePath: (basePath) => dbFile(basePath, "multi"),
        run: (basePath) => runZcodeMultiSession(basePath, spec),
      })),
    };
  }
  return {
    async seed(basePath) {
      await seedZcodeSession(basePath, 0);
      await seedZcodeSession(basePath, TURNS);
      await seedZcodeSession(basePath, LARGE_TURNS);
    },
    cases: [
      openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
      openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
      openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),
    ],
  };
}

await runAdapterMain(import.meta.url, buildDefinition(), async () => {
  if (zcodeMockServerPromise) {
    const s = await zcodeMockServerPromise;
    await s.close();
  }
  if (zcodeMultiServerPromise) {
    const s = await zcodeMultiServerPromise;
    await s.close();
  }
});
