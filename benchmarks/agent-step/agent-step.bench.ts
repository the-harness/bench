import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedMultiSessionWorkDir, MULTI_SESSION_SEED_FILE_CONTENT } from "../compare/support/multi-session.mjs";
import { shallowRef } from "reactivity";
import { createHarnessModules } from "../../tests/helpers/harness-modules.ts";
import { defineBench, main, type BenchCase, type BenchMetrics } from "../support/bench.ts";

type AgentLoopModule = typeof import("../../packages/agent-loop/src/index.ts");
type ConfiguredProvidersLlmModule = typeof import("../../packages/pi-ai/src/llm.ts");
type ContextModule = typeof import("../../packages/context/src/index.ts");
type CwdModule = typeof import("../../packages/cwd/src/index.ts");
type PiToolsModule = typeof import("../../packages/pi-tools/src/setups.ts");
type ToolCallModule = typeof import("../../packages/tool-call/src/index.ts");
type ToolCallSetups = typeof import("../../packages/tool-call/src/setups.ts");
type ContextSizeModule = typeof import("../../packages/context-size/src/index.ts");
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
type SqliteModule = typeof import("../../packages/sqlite/src/index.ts");
type CompactionSetupsModule = typeof import("../../packages/pi-compaction/src/setups.ts");

const harness = await createHarnessModules();
const [
  agentLoop,
  configuredProviders,
  contextModule,
  contextSizeModule,
  cwdModule,
  piToolsModule,
  toolCallModule,
  toolCallSetups,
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
  sqlite,
] = await Promise.all([
  harness.load<AgentLoopModule>("/packages/agent-loop/src/index.ts"),
  harness.load<ConfiguredProvidersLlmModule>("/packages/pi-ai/src/llm.ts"),
  harness.load<ContextModule>("/packages/context/src/index.ts"),
  harness.load<ContextSizeModule>("/packages/context-size/src/index.ts"),
  harness.load<CwdModule>("/packages/cwd/src/index.ts"),
  harness.load<PiToolsModule>("/packages/pi-tools/src/setups.ts"),
  harness.load<ToolCallModule>("/packages/tool-call/src/index.ts"),
  harness.load<ToolCallSetups>("/packages/tool-call/src/setups.ts"),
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
  harness.load<SqliteModule>("/packages/sqlite/src/index.ts"),
]);

const compactionSetups = await harness.load<CompactionSetupsModule>("/packages/pi-compaction/src/setups.ts");

const SESSION_ID = "bench-agent-step";
const PROVIDER_ID = "bench";
const MODEL_ID = "bench-model";

interface TierSpec {
  readonly suffix: string;
  readonly batches: number;
  readonly assistantChars: number;
  readonly toolResultChars: number;
  readonly compactEveryBatches?: number;
  readonly summaryChars?: number;
  readonly samples?: number;
}

const TIER_12_TURNS: TierSpec = {
  suffix: "12",
  batches: 12,
  assistantChars: 300,
  toolResultChars: 1_500,
};

const TIER_120_TURNS: TierSpec = {
  suffix: "120",
  batches: 120,
  assistantChars: 300,
  toolResultChars: 1_500,
};

function repeatToLength(seed: string, targetLength: number): string {
  if (seed.length >= targetLength) return seed.slice(0, targetLength);
  return seed.repeat(Math.ceil(targetLength / seed.length)).slice(0, targetLength);
}

async function seedSession(dbPath: string, spec: TierSpec): Promise<void> {
  const scope = di.Scope.createRoot({ id: SESSION_ID });
  scope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path: dbPath }),
    linkedTree.LinkedTree,
    contextModule.Context,
  ]);
  await scope.ready();
  const context = scope.get(contextModule.Context);
  const sqliteService = scope.get(sqlite.SqliteService);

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

  for (let i = 0; i < spec.batches; i++) {
    const toolCallId = `call_seed_${String(i)}` as import("../../packages/llm/src/index.ts").ToolCallId;
    const committed = context.commit([
      llm.UserMessage.create({
        content: [
          llm.TextBlock.create({
            text: `Turn ${String(i)}: verify agent step transition and context serialization.`,
          }),
        ],
      }),
      llm.AssistantMessage.create({
        provider: PROVIDER_ID,
        model: `${PROVIDER_ID}/${MODEL_ID}`,
        content: [
          llm.TextBlock.create({ text: `[${String(i)}] ${assistantTemplate}` }),
          llm.ToolCallBlock.create({
            id: toolCallId,
            name: "read_file",
            arguments: JSON.stringify({ path: `packages/pkg-${String(i % 10)}/src/index.ts`, turn: i }),
          }),
        ],
      }),
      llm.ToolResultMessage.create({
        toolCallId,
        toolName: "read_file",
        content: [llm.TextBlock.create({ text: `[${String(i)}] ${toolResultTemplate}` })],
      }),
    ]);
    if (
      spec.compactEveryBatches &&
      (i + 1) % spec.compactEveryBatches === 0 &&
      i + 1 < spec.batches
    ) {
      const toIndex = context.length - 1;
      const summaryMsg = piCompaction.CompactionSummaryMessage.create({
        from: 0,
        to: toIndex,
        summary: summaryTemplate,
        content: [llm.TextBlock.create({ text: summaryTemplate })],
      });
      scope.get(piCompaction.PiCompactionService).slices.set(committed[committed.length - 1]!.id, {
        from: 0,
        to: toIndex,
        systemMessages: [],
        messages: [summaryMsg],
      });
    }
  }

  await sqliteService.flush();
  await sqliteService.close();
  scope.dispose();
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sendToolCallSse(res: ServerResponse, onEnded: () => void): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const base = {
    id: "chatcmpl-bench-step-1",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: MODEL_ID,
  };
  res.write(
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: "Reading workspace file." }, finish_reason: null }],
    }),
  );
  res.write(
    sseChunk({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_bench_step_1",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ path: "seed.txt" }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
  );
  res.write(
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end(onEnded);
}

function sendDoneSse(res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const base = {
    id: "chatcmpl-bench-step-2",
    object: "chat.completion.chunk",
    created: 1_700_000_001,
    model: MODEL_ID,
  };
  res.write(
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }],
    }),
  );
  res.write(
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

interface MockLlmServerState {
  stepCount: number;
  tStep1ResponseEnded: number;
  tStep2RequestArrived: number;
  step2Body: string;
}

class LocalMockLlmServer {
  private readonly server: Server;
  readonly baseUrl: string;
  private state: MockLlmServerState = {
    stepCount: 0,
    tStep1ResponseEnded: 0,
    tStep2RequestArrived: 0,
    step2Body: "",
  };

  private constructor(server: Server, port: number) {
    this.server = server;
    this.baseUrl = `http://127.0.0.1:${String(port)}/v1`;
  }

  static async start(): Promise<LocalMockLlmServer> {
    let instance: LocalMockLlmServer;
    const server = createServer((req, res) => {
      void instance.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind local mock LLM server");
    }
    instance = new LocalMockLlmServer(server, addr.port);
    return instance;
  }

  reset(): void {
    this.state = {
      stepCount: 0,
      tStep1ResponseEnded: 0,
      tStep2RequestArrived: 0,
      step2Body: "",
    };
  }

  snapshot(): MockLlmServerState {
    return this.state;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const arrivedAt = performance.now();
    this.state.stepCount += 1;
    const step = this.state.stepCount;
    if (step === 2) {
      this.state.tStep2RequestArrived = arrivedAt;
    }

    const body = await readRequestBody(req);
    if (step === 1) {
      sendToolCallSse(res, () => {
        this.state.tStep1ResponseEnded = performance.now();
      });
      return;
    }

    if (step === 2) {
      this.state.step2Body = body;
      sendDoneSse(res);
      return;
    }

    res.writeHead(500);
    res.end("Unexpected step");
  }
}

let mockServerPromise: Promise<LocalMockLlmServer> | undefined;

function getMockServer(): Promise<LocalMockLlmServer> {
  mockServerPromise ??= LocalMockLlmServer.start();
  return mockServerPromise;
}

function countStep2Stats(rawBody: string): { messagesInRequest: number; requestBytes: number } {
  const requestBytes = Buffer.byteLength(rawBody, "utf8");
  try {
    const parsed = JSON.parse(rawBody) as { messages?: unknown[] };
    return {
      messagesInRequest: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
      requestBytes,
    };
  } catch {
    return { messagesInRequest: 0, requestBytes };
  }
}

async function runStepTransition(seededDbPath: string, expectedBatches: number): Promise<BenchMetrics> {
  const server = await getMockServer();
  server.reset();

  const workDir = mkdtempSync(join(tmpdir(), "bench-agent-step-"));
  const dbPath = join(workDir, "session.sqlite");
  copyFileSync(seededDbPath, dbPath);
  const fixtureText = MULTI_SESSION_SEED_FILE_CONTENT;
  seedMultiSessionWorkDir(workDir);

  const scope = di.Scope.createRoot({ id: SESSION_ID });
  scope.provideAll([
    di.createDescriptor(sqlite.SqliteService, { path: dbPath }),
    linkedTree.LinkedTree,
    harnessIdentity.HarnessIdentityService,
    fsNodeModule.NodeFsService,
    fsModule.FsService,
    contextModule.Context,
    contextSizeModule.ContextSizeService,
    di.createDescriptor(cwdModule.CwdService, workDir),
    toolCallModule.ToolCallService,
    piCompaction.PiCompactionService,
    modelProvider.ModelProviderManager,
    modelSelection.ModelSelectionService,
    agentLoop.AgentLoop,
  ]);
  scope.setup(() => {
    fsNodeSetups.useLocalOsFsProvider();
    compactionSetups.useCompactionConstructMessagesHook();
    compactionSetups.useCompactionHandleErrorHook();
    toolCallSetups.useToolCallBatchDedupHook();
    toolCallSetups.useToolCallDeclarationsHook();
    toolCallSetups.useToolCallExecuteHook();
    piToolsModule.useReadTool();
    piToolsModule.useBashTool();
    piToolsModule.useEditTool();
    piToolsModule.useWriteTool();
    piToolsModule.useGrepTool();
    piToolsModule.useFindTool();
    piToolsModule.useLsTool();
  });
  await scope.ready();

  try {
    const providerManager = scope.get(modelProvider.ModelProviderManager);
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
            contextWindow: 200_000,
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
    const selection = scope.get(modelSelection.ModelSelectionService);
    selection.select(`${PROVIDER_ID}/${MODEL_ID}`);
    const modelScope = selection.modelScope;
    if (!modelScope) throw new Error("Configured benchmark model was not registered");
    await modelScope.ready();

    const context = scope.get(contextModule.Context);
    const expectedMessages = expectedBatches * 3;
    if (context.length !== expectedMessages) {
      throw new Error(`Expected ${expectedMessages} seeded messages, got ${context.length}`);
    }
    const loop = scope.get(agentLoop.AgentLoop);
    const sqliteService = scope.get(sqlite.SqliteService);

    context.pending.push(
      llm.UserMessage.create({
        content: [llm.TextBlock.create({ text: "Read seed.txt and summarize the exported values." })],
      }),
    );

    while (loop.shouldSend()) {
      await loop.run();
      const error = context.state.get(agentLoop.StopField);
      if (error) throw new Error(`Benchmark run failed: ${error.message}`);
    }
    const snap = server.snapshot();
    if (snap.stepCount !== 2) {
      throw new Error(`expected 2 steps, got ${String(snap.stepCount)}`);
    }
    if (snap.tStep1ResponseEnded === 0 || snap.tStep2RequestArrived === 0) {
      throw new Error("missing step transition timestamps from mock LLM server");
    }

    const request = JSON.parse(snap.step2Body);
    const toolResult = request.messages.findLast((message: { role: string; tool_call_id?: string }) => message.role === "tool" && message.tool_call_id === "call_bench_step_1");
    if (!toolResult || typeof toolResult.content !== "string" || !toolResult.content.includes(fixtureText.trim())) throw new Error("Next request did not contain the actual file contents");
    await sqliteService.flush();
    await sqliteService.close();

    const transitionMs = snap.tStep2RequestArrived - snap.tStep1ResponseEnded;
    const { messagesInRequest, requestBytes } = countStep2Stats(snap.step2Body);
    return {
      durationMs: transitionMs,
      stepTransitionMs: transitionMs,
      requestBytes,
      messagesInRequest,
      messages: context.length,
    };
  } finally {
    scope.dispose();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function stepCase(id: string, spec: TierSpec, measures: string): BenchCase {
  return {
    id,
    measures,
    samples: spec.samples ?? 5,
    run(path) {
      return runStepTransition(`${path}-${spec.suffix}`, spec.batches);
    },
  };
}

const definition = defineBench({
  seed: async (path) => {
    await seedSession(`${path}-${TIER_12_TURNS.suffix}`, TIER_12_TURNS);
    await seedSession(`${path}-${TIER_120_TURNS.suffix}`, TIER_120_TURNS);
  },
  cases: [
    stepCase(
      "step-12-turn",
      TIER_12_TURNS,
      "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
    ),
    stepCase(
      "step-120-turn",
      TIER_120_TURNS,
      "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
    ),
  ],
});

async function closeAll(): Promise<void> {
  if (mockServerPromise) {
    const server = await mockServerPromise;
    await server.close();
  }
  await harness.close();
}

void main(import.meta.url, definition, closeAll);
