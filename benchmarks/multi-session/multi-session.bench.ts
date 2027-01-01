import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { shallowRef } from "reactivity";
import { createHarnessModules } from "../../tests/helpers/harness-modules.ts";
import { startOutOfProcessMockOpenAiServer } from "../compare/support/mock-llm-server.mjs";
import {
  MULTI_SESSION_MAX_SESSIONS,
  MULTI_SESSION_SEED_TURNS,
  MULTI_SESSION_STRESS_ARRIVAL_MS,
  MULTI_SESSION_SYSTEM_PROMPT,
  multiSessionArrivalGate,
  multiSessionToolSequence,
  multiSessionPrompt,
  validateMultiSessionFiles,
  summarizeMultiSession,
  seedMultiSessionWorkDir,
} from "../compare/support/multi-session.mjs";
import { assistantTurnText, userTurnText } from "../session-open/workload.ts";
import { defineBench, main, type BenchCase, type BenchMetrics } from "../support/bench.ts";

type AgentLoopModule = typeof import("../../packages/agent-loop/src/index.ts");
type ConfiguredProvidersLlmModule = typeof import("../../packages/pi-ai/src/llm.ts");
type ContextModule = typeof import("../../packages/context/src/index.ts");
type ContextSizeModule = typeof import("../../packages/context-size/src/index.ts");
type CwdModule = typeof import("../../packages/cwd/src/index.ts");
type DiModule = typeof import("../../packages/di/src/index.ts");
type FsModule = typeof import("../../packages/fs/src/index.ts");
type FsNodeModule = typeof import("../../packages/fs-node/src/index.ts");
type FsNodeSetupsModule = typeof import("../../packages/fs-node/src/setups.ts");
type HarnessIdentityModule = typeof import("../../packages/harness-identity/src/index.ts");
type LinkedTreeModule = typeof import("../../packages/linked-tree/src/index.ts");
type LlmModule = typeof import("../../packages/llm/src/index.ts");
type ModelProviderModule = typeof import("../../packages/model-provider/src/index.ts");
type ModelSelectionModule = typeof import("../../packages/model-selection/src/index.ts");
type PiCompactionModule = typeof import("../../packages/pi-compaction/src/index.ts");
type PiToolsModule = typeof import("../../packages/pi-tools/src/setups.ts");
type SqliteModule = typeof import("../../packages/sqlite/src/index.ts");
type CompactionSetupsModule = typeof import("../../packages/pi-compaction/src/setups.ts");
type ToolCallModule = typeof import("../../packages/tool-call/src/index.ts");
type ToolCallSetups = typeof import("../../packages/tool-call/src/setups.ts");

const harness = await createHarnessModules();
const [
  agentLoop,
  configuredProviders,
  contextModule,
  contextSizeModule,
  cwdModule,
  di,
  fsModule,
  fsNodeModule,
  fsNodeSetups,
  harnessIdentity,
  linkedTree,
  llm,
  modelProvider,
  modelSelection,
  piCompaction,
  piToolsModule,
  sqlite,
  toolCallModule,
  toolCallSetups,
] = await Promise.all([
  harness.load<AgentLoopModule>("/packages/agent-loop/src/index.ts"),
  harness.load<ConfiguredProvidersLlmModule>("/packages/pi-ai/src/llm.ts"),
  harness.load<ContextModule>("/packages/context/src/index.ts"),
  harness.load<ContextSizeModule>("/packages/context-size/src/index.ts"),
  harness.load<CwdModule>("/packages/cwd/src/index.ts"),
  harness.load<DiModule>("/packages/di/src/index.ts"),
  harness.load<FsModule>("/packages/fs/src/index.ts"),
  harness.load<FsNodeModule>("/packages/fs-node/src/index.ts"),
  harness.load<FsNodeSetupsModule>("/packages/fs-node/src/setups.ts"),
  harness.load<HarnessIdentityModule>("/packages/harness-identity/src/index.ts"),
  harness.load<LinkedTreeModule>("/packages/linked-tree/src/index.ts"),
  harness.load<LlmModule>("/packages/llm/src/index.ts"),
  harness.load<ModelProviderModule>("/packages/model-provider/src/index.ts"),
  harness.load<ModelSelectionModule>("/packages/model-selection/src/index.ts"),
  harness.load<PiCompactionModule>("/packages/pi-compaction/src/index.ts"),
  harness.load<PiToolsModule>("/packages/pi-tools/src/setups.ts"),
  harness.load<SqliteModule>("/packages/sqlite/src/index.ts"),
  harness.load<ToolCallModule>("/packages/tool-call/src/index.ts"),
  harness.load<ToolCallSetups>("/packages/tool-call/src/setups.ts"),
]);

const compactionSetups = await harness.load<CompactionSetupsModule>("/packages/pi-compaction/src/setups.ts");

const PROVIDER_ID = "bench";
const MODEL_ID = "bench-model";

interface CaseSpec {
  readonly sessions: number;
  readonly turnsPerSession: number;
  readonly streamChunks?: number;
  readonly samples?: number;
}

function sessionIdFor(index: number): string {
  return `bench-multi-${String(index).padStart(4, "0")}`;
}

let mockProcessPromise:
  | ReturnType<typeof startOutOfProcessMockOpenAiServer>
  | undefined;

function getMockLlmProcess() {
  mockProcessPromise ??= startOutOfProcessMockOpenAiServer({
    model: MODEL_ID,
    toolSequence: multiSessionToolSequence(),
  });
  return mockProcessPromise;
}

async function seedAllSessions(dbPath: string): Promise<void> {
  const rootScope = di.Scope.createRoot();
  rootScope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path: dbPath }),
    linkedTree.LinkedTree,
  ]);
  await rootScope.ready();

  const sqliteService = rootScope.get(sqlite.SqliteService);
  try {
    for (let s = 0; s < MULTI_SESSION_MAX_SESSIONS; s++) {
      const sessionScope = rootScope.createChild({ id: sessionIdFor(s) });
      sessionScope.provide(contextModule.Context);
      await sessionScope.ready();
      const context = sessionScope.get(contextModule.Context);
      context.commit([
        llm.SystemMessage.create({
          content: [llm.TextBlock.create({ text: MULTI_SESSION_SYSTEM_PROMPT })],
        }),
      ]);
      for (let t = 0; t < MULTI_SESSION_SEED_TURNS; t++) {
        context.commit([
          llm.UserMessage.create({
            content: [
              llm.TextBlock.create({
                text: userTurnText(t),
              }),
            ],
          }),
          llm.AssistantMessage.create({
            provider: PROVIDER_ID,
            model: MODEL_ID,
            content: [
              llm.TextBlock.create({
                text: assistantTurnText(t),
              }),
            ],
          }),
        ]);
      }
      sessionScope.dispose();
    }
    await sqliteService.flush();
    await sqliteService.close();
  } finally {
    rootScope.dispose();
  }
}

async function runConcurrentSessions(seededDbPath: string, spec: CaseSpec): Promise<BenchMetrics> {
  const server = await getMockLlmProcess();
  await server.reset({
    model: MODEL_ID,
    toolSequence: multiSessionToolSequence(),
    streamChunks: spec.streamChunks ?? 1,
  });

  const workDir = mkdtempSync(join(tmpdir(), "bench-multi-session-"));
  seedMultiSessionWorkDir(workDir);
  const dbPath = join(workDir, "session.sqlite");
  copyFileSync(seededDbPath, dbPath);

  const rootScope = di.Scope.createRoot();
  rootScope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path: dbPath }),
    linkedTree.LinkedTree,
    harnessIdentity.HarnessIdentityService,
    fsNodeModule.NodeFsService,
    fsModule.FsService,
    modelProvider.ModelProviderManager,
  ]);
  rootScope.setup(() => {
    fsNodeSetups.useLocalOsFsProvider();
  });
  await rootScope.ready();

  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });

  try {
    const providerManager = rootScope.get(modelProvider.ModelProviderManager);
    const providerState = shallowRef({
      summary: {
        id: PROVIDER_ID,
        name: "Bench Mock",
        protocol: "openai-completions" as const,
        baseUrl: server.baseUrl,
        source: "config" as const,
        models: [
          {
            id: MODEL_ID,
            name: MODEL_ID,
            contextWindow: 2_000_000,
            maxTokens: 4096,
            supportsToolCalls: true,
            reasoning: false,
            vision: false,
          },
        ],
      },
      apiKey: "bench-key",
    });
    const providerScope = providerManager.createProviderScope(PROVIDER_ID);
    providerScope.provide(
      modelProvider.ModelProvider,
      di.createDescriptor(configuredProviders.ConfiguredLlmProvider, providerState),
    );

    await providerScope.ready();

    const sqliteService = rootScope.get(sqlite.SqliteService);
    const preparedSessions = await Promise.all(
      Array.from({ length: spec.sessions }, async (_, index) => {
        const id = sessionIdFor(index);
        const sessionScope = rootScope.createChild({ id });
        sessionScope.provideAll([
          contextModule.Context,
          contextSizeModule.ContextSizeService,
          di.createDescriptor(cwdModule.CwdService, workDir),
          piCompaction.PiCompactionService,
          modelSelection.ModelSelectionService,
          toolCallModule.ToolCallService,
          agentLoop.AgentLoop,
        ]);
        sessionScope.setup(() => {
          compactionSetups.useCompactionConstructMessagesHook();
          compactionSetups.useCompactionHandleErrorHook();
          toolCallSetups.useToolCallBatchDedupHook();
          toolCallSetups.useToolCallDeclarationsHook();
          toolCallSetups.useToolCallExecuteHook();
          piToolsModule.useReadTool();
          piToolsModule.useWriteTool();
          piToolsModule.useBashTool();
        });
        await sessionScope.ready();
        const selection = sessionScope.get(modelSelection.ModelSelectionService);
        selection.select(`${PROVIDER_ID}/${MODEL_ID}`);
        const modelScope = selection.modelScope;
        if (!modelScope) throw new Error(`Mock model ${PROVIDER_ID}/${MODEL_ID} was not registered`);
        await modelScope.ready();

        const context = sessionScope.get(contextModule.Context);
        const loop = sessionScope.get(agentLoop.AgentLoop);

        return { id, sessionScope, context, loop };
      }),
    );

    let batchCounts: number[] = [];
    let durationMs = 0;
    try {
      const expectedMessages = 1 + MULTI_SESSION_SEED_TURNS * 2;
      for (const { id, context } of preparedSessions) {
        if (context.length !== expectedMessages) {
          throw new Error(`${id}: expected ${expectedMessages} seeded messages, got ${context.length}`);
        }
      }
      loopMonitor.enable();
      const startMs = performance.now();
      const waitForArrival = multiSessionArrivalGate(spec.sessions);
      batchCounts = await Promise.all(
        preparedSessions.map(async ({ id, context, loop }, index) => {
          await waitForArrival(index);
          for (let t = 0; t < spec.turnsPerSession; t++) {
            context.pending.push(
              llm.UserMessage.create({
                content: [
                  llm.TextBlock.create({
                    text: multiSessionPrompt(id, t),
                  }),
                ],
              }),
            );
            while (loop.shouldSend()) {
              await loop.run();
              const error = context.state.get(agentLoop.StopField);
              if (error) throw new Error(`Benchmark run failed for ${id} turn ${t}: ${error.message}`);
            }
          }
          return context.length;
        }),
      );
      durationMs = performance.now() - startMs;
      loopMonitor.disable();
    } finally {
      for (const { sessionScope } of preparedSessions) {
        sessionScope.dispose();
      }
      await sqliteService.flush();
      await sqliteService.close();
    }

    const stats = await server.stats();
    validateMultiSessionFiles(workDir, preparedSessions.map(({ id }) => id));
    const summary = summarizeMultiSession({
      durationMs,
      sessions: spec.sessions,
      turnsPerSession: spec.turnsPerSession,
      stats,
      loopDelayP99Ms: loopMonitor.percentile(99) / 1e6,
      loopDelayMaxMs: loopMonitor.max / 1e6,
    });
    const totalMessages = batchCounts.reduce((sum, count) => sum + count, 0);

    return {
      ...summary.metrics,
      messages: totalMessages,
    };
  } finally {
    rootScope.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function multiSessionCase(id: string, spec: CaseSpec, measures: string): BenchCase {
  return {
    id,
    measures,
    samples: spec.samples ?? 3,
    isolate: true,
    run(path) {
      return runConcurrentSessions(path, spec);
    },
  };
}

const definition = defineBench({
  seed: seedAllSessions,
  cases: [
    multiSessionCase(
      "concurrent-1-session",
      { sessions: 1, turnsPerSession: 3, streamChunks: 100, samples: 5 },
      "1 个 session 执行（3 轮 read/write/bash+reply，每轮 100 text_delta chunks，共享 SqliteService，独立 Mock LLM 进程）",
    ),
    multiSessionCase(
      "concurrent-5-sessions",
      { sessions: 5, turnsPerSession: 3, streamChunks: 100, samples: 5 },
      "5 个 session 并发执行（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，共享 SqliteService，独立 Mock LLM 进程）",
    ),
    multiSessionCase(
      "concurrent-32-sessions",
      { sessions: 32, turnsPerSession: 3, streamChunks: 100, samples: 3 },
      "32 个 session 并发执行（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，共享 SqliteService，独立 Mock LLM 进程）",
    ),
    multiSessionCase(
      "concurrent-256-sessions",
      { sessions: 256, turnsPerSession: 3, streamChunks: 100, samples: 3 },
      `256 个 session 每 ${MULTI_SESSION_STRESS_ARRIVAL_MS} ms 提交一个（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，共享 SqliteService，独立 Mock LLM 进程）`,
    ),
  ],
});

async function closeAll(): Promise<void> {
  if (mockProcessPromise) {
    const server = await mockProcessPromise;
    await server.close();
  }
  await harness.close();
}

void main(import.meta.url, definition, closeAll);
