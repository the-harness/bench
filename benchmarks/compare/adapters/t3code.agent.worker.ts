import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { userTurnText, assistantTurnText } from "../../session-open/workload.ts";
import { runAdapterMain } from "../support/adapter.ts";
import { startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import { MULTI_SESSION_CASES, multiSessionArrivalGate, multiSessionPrompt, seedMultiSessionWorkDir, sessionIdFor, startLoopDelayMonitor, summarizeMultiSession, validateMultiSessionFiles } from "../support/multi-session.mjs";
const root = process.env.T3CODE_ROOT!;
const serverDir = join(root, "apps/server");
const require = createRequire(join(serverDir, "package.json"));
const module = async (name: string) => {
  if (name.startsWith("@t3tools/")) {
    const [packageName, ...subpath] = name.slice("@t3tools/".length).split("/");
    return import(pathToFileURL(join(root, "packages", packageName!, "src", `${subpath.join("/") || "index"}.ts`)).href);
  }
  if (name.startsWith("effect-codex-app-server/")) {
    return import(pathToFileURL(join(serverDir, "node_modules/effect-codex-app-server/src", `${name.split("/")[1]}.ts`)).href);
  }
  return import(pathToFileURL(require.resolve(name)).href);
};
const source = async (name: string) => import(pathToFileURL(join(serverDir, "src", name)).href);
const [Effect, Layer, Stream, Deferred, DateTime, Schema, FS, Digest, Spawner, NodeServices, NodeCrypto, Contracts, Adapter, Client, Ids, Mcp, Config] = await Promise.all([
  ...["effect/Effect", "effect/Layer", "effect/Stream", "effect/Deferred", "effect/DateTime", "effect/Schema", "effect/FileSystem", "effect/crypto/Digest", "effect/process/ChildProcessSpawner", "@effect/platform-node/NodeServices", "@effect/platform-node/NodeCrypto", "@t3tools/contracts"].map(module),
  source("orchestration-v2/Adapters/CodexAdapterV2.ts"), module("effect-codex-app-server/client"), module("@t3tools/provider-core/server/IdAllocator"), module("@t3tools/provider-core/server/McpProviderSessions"), source("orchestration-v2/testkit/ProviderReplayHarness.ts"),
]);
const nativeTools = [
  { cmd: "cat seed.txt", expectedOutputIncludes: "value_23 = 46", classifyNativeBashEmptyOutput: true },
  { cmd: "printf 'turn 1 for {{sessionId}}\\n' > out-{{sessionId}}.txt", expectedOutputIncludes: "Process exited with code 0" },
  { cmd: "cat out-{{sessionId}}.txt", expectedOutputIncludes: "turn 1 for {{sessionId}}", classifyNativeBashEmptyOutput: true },
].map(({ cmd, expectedOutputIncludes, classifyNativeBashEmptyOutput }) => ({
  name: "exec_command",
  arguments: JSON.stringify({ cmd, max_output_tokens: 2000 }),
  expectedOutputIncludes,
  ...(classifyNativeBashEmptyOutput ? { classifyNativeBashEmptyOutput: true } : {}),
}));
const server = await startOutOfProcessMockOpenAiServer();
async function run(basePath: string, sessions: number, historyTurns: number, multi: boolean) {
  mkdirSync(basePath, { recursive: true });
  const workDir = mkdtempSync(join(basePath, "native-"));
  seedMultiSessionWorkDir(workDir);
  await server.reset({
    model: "gpt-5.4",
    toolSequence: multi ? nativeTools : [nativeTools[0]],
    streamChunks: multi ? 100 : 1,
    expectedHistoryText: multi ? userTurnText(historyTurns - 1) : `Turn ${historyTurns - 1}: verify agent step transition and context serialization.`,
    waitForNativeCommands: true,
  });
  let monitor: ReturnType<typeof startLoopDelayMonitor>;
  const settings = Schema.decodeSync(Contracts.CodexSettings)({ binaryPath: process.env.BENCH_CODEX_BIN || "codex", homePath: join(workDir, "codex-home") });
  mkdirSync(settings.homePath, { recursive: true });
  const configArgs = [
    'model_provider="bench"',
    `model_providers.bench={name="Benchmark",base_url="${server.baseUrl}",wire_api="responses",requires_openai_auth=false,supports_websockets=false}`,
    'model="gpt-5.4"', 'check_for_update_on_startup=false',
  ].flatMap((value) => ["-c", value]);
  let started = 0;
  let durationMs = 0;
  let nativeExited = true;
  const waitForArrival = multiSessionArrivalGate(sessions);
  const program = Effect.gen(function* () {
    const spawner = yield* Spawner.ChildProcessSpawner;
    const inheritedCapabilities = process.platform === "linux" && process.getuid?.() !== 0
      && [...readFileSync("/proc/self/status", "utf8").matchAll(/^Cap(?:Inh|Prm|Eff|Amb):\s*([0-9a-f]+)$/gm)]
        .some((match) => BigInt(`0x${match[1]}`) !== 0n);
    // Non-root bubblewrap rejects inherited capabilities, including ambient CAP_IPC_LOCK on runners.
    const args = [...configArgs, "app-server"];
    const { command } = yield* Adapter.makeCodexAppServerSpawnCommand({
      command: inheritedCapabilities ? "setpriv" : settings.binaryPath,
      args: inheritedCapabilities ? ["--ambient-caps=-all", "--inh-caps=-all", "--", settings.binaryPath, ...args] : args,
      cwd: workDir,
      env: { ...process.env, CODEX_HOME: settings.homePath },
    });
    const handle = yield* spawner.spawn(command);
    nativeExited = false;
    yield* Effect.addFinalizer(() => Effect.gen(function* () {
      // Client finalizers send EOF first so app-server can drain threads and native helpers.
      yield* handle.exitStatus.pipe(Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => handle.kill({ forceKillAfter: "2 seconds" }).pipe(
          Effect.andThen(handle.exitStatus),
          Effect.timeout("5 seconds"),
        ),
      }), Effect.interruptible);
      nativeExited = true;
    }));
    const clientContext = yield* Layer.build(Client.layerChildProcess(handle));
    const client = yield* Effect.service(Client.CodexAppServerClient).pipe(Effect.provide(clientContext));
    const adapter = yield* Adapter.makeCodexAdapterV2({ instanceId: Contracts.ProviderInstanceId.make("codex"), settings, environment: process.env, clientFactory: { open: () => Effect.succeed(client) }, digest: yield* Digest.Digest, fileSystem: yield* FS.FileSystem, idAllocator: yield* Ids.IdAllocatorV2, serverConfig: yield* Config.makeReplayServerConfig("benchmark-native") });
    const selection = { instanceId: Contracts.ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const policy = { runtimeMode: "auto-accept-edits", interactionMode: "default", cwd: workDir };
    const runtime = yield* adapter.openSession({ threadId: Contracts.ThreadId.make(sessionIdFor(0)), providerSessionId: Contracts.ProviderSessionId.make("provider-bench"), modelSelection: selection, runtimePolicy: policy });
    const completions = new Map();
    yield* runtime.events.pipe(Stream.runForEach((event: any) => {
      if (event.type !== "turn.terminal") return Effect.void;
      const completed = completions.get(event.providerThreadId);
      if (!completed) return Effect.void;
      return event.status === "completed" ? Deferred.succeed(completed, undefined) : Deferred.fail(completed, new Error(`T3 native turn failed: ${JSON.stringify(event)}`));
    }), Effect.forkScoped);
    const runners = yield* Effect.forEach(Array.from({ length: sessions }, (_, i) => i), (index) => Effect.gen(function* () {
      const id = sessionIdFor(index);
      const threadId = Contracts.ThreadId.make(id);
      let completed: any;
      const providerThread = yield* runtime.ensureThread({ threadId, modelSelection: selection, runtimePolicy: policy });
      if (historyTurns > 0) {
        const messages = Array.from({ length: historyTurns * 2 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: multi ? (i % 2 ? assistantTurnText(Math.floor(i / 2)) : userTurnText(Math.floor(i / 2))) : (i % 2 ? `[${Math.floor(i / 2)}] ${"Inspecting workspace files and preparing tool execution for the current step. ".repeat(5).slice(0, 300)}` : `Turn ${Math.floor(i / 2)}: verify agent step transition and context serialization.`), threadId, runId: null, itemId: Contracts.TurnItemId.make(`history-${i}`), providerThreadId: providerThread.id, status: "completed", kind: i % 2 ? "assistant_message" : "user_message" }));
        const injected = yield* runtime.injectHistory({ providerThread, messages, context: "" });
        if (!injected) return yield* Effect.fail(new Error("Native Codex does not support T3 history injection"));
      }
      return Effect.gen(function* () {
      yield* Effect.promise(() => waitForArrival(index));
      for (let turn = 0; turn < (multi ? 3 : 1); turn++) {
        completed = yield* Deferred.make();
        completions.set(providerThread.id, completed);
        const now = yield* DateTime.now;
        const appThread = { createdBy: "user", creationSource: "web", id: threadId, projectId: Contracts.ProjectId.make("bench-project"), title: id, providerInstanceId: selection.instanceId, modelSelection: selection, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: workDir, activeProviderThreadId: providerThread.id, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }, forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, settledOverride: null, settledAt: null, lastVisitedAt: null, deletedAt: null };
        yield* runtime.startTurn({ appThread, threadId, providerThread, runId: Contracts.RunId.make(`run-${id}-${turn}`), runOrdinal: turn + 1, providerTurnOrdinal: turn + 1, attemptId: Contracts.RunAttemptId.make(`attempt-${id}-${turn}`), rootNodeId: Contracts.NodeId.make(`node-${id}-${turn}`), message: { createdBy: "user", creationSource: "web", messageId: Contracts.MessageId.make(`message-${id}-${turn}`), text: multiSessionPrompt(id, turn), attachments: [] }, modelSelection: selection, runtimePolicy: policy });
        yield* Deferred.await(completed);
      }
      });
    }), { concurrency: 8 });
    monitor = startLoopDelayMonitor();
    started = performance.now();
    yield* Effect.all(runners, { concurrency: "unbounded" });
    durationMs = performance.now() - started;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Ids.layer, Mcp.layer)), Effect.timeout("480 seconds"));
  try {
    await Effect.runPromise(program);
    const stats = await server.stats();
    if (multi) {
      const expectedSessionIds = Array.from({ length: sessions }, (_, i) => sessionIdFor(i));
      const summary = summarizeMultiSession({ durationMs, sessions, turnsPerSession: 3, stats, ...monitor.stop(), allowNativeBashEmptyOutput: true, expectedSessionIds });
      validateMultiSessionFiles(workDir, expectedSessionIds);
      return summary;
    }
    const session = stats.sessions[0];
    const toolPolls = session?.toolPolls ?? 0;
    if (stats.sessions.length !== 1 || stats.totalRequests !== 2 + toolPolls || stats.transitionsMs.length !== 1
      || session.completedToolCalls !== 1 || session.toolValidationFailures.length) {
      throw new Error(`Invalid T3 native transition: ${JSON.stringify(stats)}`);
    }
    return { durationMs: stats.transitionsMs[0], metrics: { durationMs, requests: stats.totalRequests, toolTransitions: 1, toolPolls } };
  } finally {
    monitor?.stop();
    if (nativeExited) rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
const multi = process.env.BENCH_SCENARIO === "multi-session";
await runAdapterMain(import.meta.url, {
  seed: (path) => { mkdirSync(path, { recursive: true }); },
  cases: multi ? MULTI_SESSION_CASES.map((spec) => ({ ...spec, measures: `${spec.measures}；T3 CodexAdapterV2 → Codex app-server 原生 exec_command`, run: (path: string) => run(path, spec.sessions, 20, true) })) : [12, 120].map((turns) => ({ id: `step-${turns}-turn`, scale: `step-${turns}-turn` as any, samples: 5, measures: `T3 CodexAdapterV2 + Codex app-server；${turns} 轮用户与助手历史及 exec_command read → reply`, run: (path: string) => run(path, 1, turns, false) })),
}, () => server.close());
