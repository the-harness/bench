import { serializeHistoryPage } from "../../session-open/validation.ts";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAdapterMain } from "../support/adapter.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import {
  MULTI_SESSION_CASES,
  MULTI_SESSION_SEED_TURNS,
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

const etaRoot = process.env.ETA_ROOT;
const { SessionLog } = await import(
  pathToFileURL(join(etaRoot, "packages/eta-core/src/session/session-log.ts")).href
);
const { fakeModels } = await import(
  pathToFileURL(join(etaRoot, "packages/eta-core/src/testing/fake-provider.ts")).href
);
const { openSession } = await import(
  pathToFileURL(join(etaRoot, "packages/eta-harness/src/open.ts")).href
);
const { JsonlStorage } = await import(
  pathToFileURL(join(etaRoot, "packages/eta-storage-jsonl/src/index.ts")).href
);

function journalFile(basePath, turns) {
  return join(`${basePath}-${String(turns)}`, "journal.jsonl");
}

async function seedEtaSession(basePath, turns) {
  const path = journalFile(basePath, turns);
  mkdirSync(dirname(path), { recursive: true });
  const storage = await JsonlStorage.open(path);
  try {
    const log = SessionLog.create(storage);
    const baseTime = 1_700_000_000_000;
    for (let index = 0; index < turns; index++) {
      log.recordMessage({
        role: "user",
        content: [{ type: "text", text: userTurnText(index) }],
        timestamp: baseTime + index * 2,
      });
      log.recordMessage({
        role: "assistant",
        content: [{ type: "text", text: assistantTurnText(index) }],
        api: "openai-completions",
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
    await log.commit();
  } finally {
    await storage.close();
  }
}

const models = fakeModels([]);

async function openEtaSession(basePath, turns) {
  const start = performance.now();
  const path = journalFile(basePath, turns);
  const storage = await JsonlStorage.open(path);
  const session = await openSession({
    storage,
    models,
    sessionId: SESSION_ID,
    cwd: dirname(path),
  });
  try {
    serializeHistoryPage(session.transcript.slice(-30), 0, turns);
    return { durationMs: performance.now() - start, metrics: { messages: Math.min(30, turns * 2) } };
  } finally {
    session.stop();
    await storage.close();
  }
}

function openCase(id, scale, turns, measures, samples) {
  return {
    id,
    scale,
    measures,
    samples,
    storagePath: (basePath) => journalFile(basePath, turns),
    async run(basePath) {
      return await openEtaSession(basePath, turns);
    },
  };
}

const scenario = process.env.BENCH_SCENARIO || "session-open";

const AGENT_STEP_TIERS = {
  "12": { suffix: "12", turns: 12, assistantChars: 300, toolResultChars: 1_500 },
  "120": { suffix: "120", turns: 120, assistantChars: 300, toolResultChars: 1_500 },
};

function repeatToLength(seed, targetLength) {
  if (seed.length >= targetLength) return seed.slice(0, targetLength);
  return seed.repeat(Math.ceil(targetLength / seed.length)).slice(0, targetLength);
}

function agentStepJournalFile(basePath, suffix) {
  return join(`${basePath}-${suffix}`, "journal.jsonl");
}

async function seedEtaAgentStep(basePath, tier) {
  const path = agentStepJournalFile(basePath, tier.suffix);
  mkdirSync(dirname(path), { recursive: true });
  const storage = await JsonlStorage.open(path, { fsyncOnCommit: false });
  const assistantTemplate = repeatToLength(
    "Inspecting workspace files and preparing tool execution for the current step. ",
    tier.assistantChars,
  );
  const toolResultTemplate = repeatToLength(
    '{"ok":true,"line":42,"content":"export function stepTransition(input: unknown) { return input; }"}\n',
    tier.toolResultChars,
  );
  const summaryTemplate = tier.summaryChars
    ? repeatToLength(
        "Compacted handoff summary of prior investigation steps, file paths, and tool outcomes. ",
        tier.summaryChars,
      )
    : "";
  try {
    const log = SessionLog.create(storage);
    const baseTime = 1_700_000_000_000;
    for (let index = 0; index < tier.turns; index++) {
      const toolCallId = `call_seed_${String(index)}`;
      log.recordMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `Turn ${String(index)}: verify agent step transition and context serialization.`,
          },
        ],
        timestamp: baseTime + index * 3,
      });
      log.recordMessage({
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
        api: "openai-completions",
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
        stopReason: "toolUse",
        timestamp: baseTime + index * 3 + 1,
      });
      log.recordMessage({
        role: "toolResult",
        toolCallId,
        toolName: "read_file",
        content: [{ type: "text", text: `[${String(index)}] ${toolResultTemplate}` }],
        isError: false,
        timestamp: baseTime + index * 3 + 2,
      });
      if (
        tier.compactEveryTurns &&
        (index + 1) % tier.compactEveryTurns === 0 &&
        index + 1 < tier.turns
      ) {
        log.record({
          id: `comp_seed_${String(index)}`,
          parentId: null,
          type: "compaction",
          summary: summaryTemplate,
          retainedTail: [],
          tokensBefore: 800_000,
        });
      }
    }
    await log.commit();
  } finally {
    await storage.close();
  }
}

let historyPageOfFn;
async function getHistoryPageOf() {
  if (!historyPageOfFn) {
    ({ historyPageOf: historyPageOfFn } = await import(
      pathToFileURL(join(etaRoot, "packages/eta-server/src/search.ts")).href
    ));
  }
  return historyPageOfFn;
}

let convertToLlmFn;
async function getConvertToLlm() {
  if (!convertToLlmFn) {
    ({ convertToLlm: convertToLlmFn } = await import(
      pathToFileURL(join(etaRoot, "packages/eta-harness/src/prompts/summaries.ts")).href
    ));
  }
  return convertToLlmFn;
}

async function openEtaHistoryPage(basePath, pages) {
  const historyPageOf = await getHistoryPageOf();
  const path = journalFile(basePath, LARGE_TURNS);
  const storage = await JsonlStorage.open(path);
  const session = await openSession({ storage, models, sessionId: SESSION_ID, cwd: dirname(path) });
  try {
    const entries = session.log.graph.pathOldestFirst();
    let beforeSeq;
    for (let i = 0; i < pages; i++) {
      const page = historyPageOf(entries, { beforeSeq, limit: 30 });
      serializeHistoryPage(page.rows, i, LARGE_TURNS);
      beforeSeq = page.rows[0].seq;
    }
    return { metrics: { pages, messages: pages * 30 } };
  } finally {
    session.stop();
    await storage.close();
  }
}

let etaMockServerPromise;
let etaMultiServerPromise;

function getEtaMockServer() {
  etaMockServerPromise ??= startMockOpenAiServer({ model: "mock-model", toolName: "noop_tool" });
  return etaMockServerPromise;
}

function getEtaMultiServer() {
  etaMultiServerPromise ??= startOutOfProcessMockOpenAiServer({
    model: "mock-model",
    toolName: "noop_tool",
  });
  return etaMultiServerPromise;
}

async function runEtaAgentStep(basePath, suffix) {
  const { realModels } = await import(
    pathToFileURL(join(etaRoot, "packages/eta-core/src/testing/real-models.ts")).href
  );
  const server = await getEtaMockServer();
  server.reset({ model: "mock-model", toolName: "esmrun", toolArguments: JSON.stringify({ script: 'await view("seed.txt")' }), expectedOutputIncludes: "value_23 = 46", expectedHistoryText: `Turn ${suffix === "120" ? "119" : "11"}: verify agent step transition and context serialization.` });

  const workDir = mkdtempSync(join(tmpdir(), "bench-eta-step-"));
  seedMultiSessionWorkDir(workDir);
  const workJournal = join(workDir, "journal.jsonl");
  copyFileSync(agentStepJournalFile(basePath, suffix), workJournal);

  const models = realModels({
    id: "local",
    baseUrl: server.baseUrl,
    apiKey: "test-key",
    models: [{ id: "mock-model" }],
  });

  const storage = await JsonlStorage.open(workJournal);
  let opened;
  try {
    opened = await openSession({
      storage,
      models,
      cwd: workDir,
      esm: { root: join(workDir, "realm") },
      config: {
        model: { provider: "local", modelId: "mock-model" },
      },
    });
    opened.kernel.config.update({
      model: { provider: "local", modelId: "mock-model" },
    });
    opened.kernel.nextRun("Read seed.txt and summarize the exported values.");
    const result = await opened.runner.run();
    if (result.status !== "completed") {
      throw new Error(`Unexpected eta run status: ${String(result.status)}`);
    }
    return { durationMs: server.transitionMs() };
  } finally {
    opened?.stop();
    if (opened) await opened.kernel.dispose();
    await storage.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runEtaMultiSession(basePath, spec) {
  const { realModels } = await import(
    pathToFileURL(join(etaRoot, "packages/eta-core/src/testing/real-models.ts")).href
  );

  const server = await getEtaMultiServer();
  await server.reset({
    model: "mock-model",
    toolSequence: [
      { name: "esmrun", arguments: JSON.stringify({ script: 'await view("seed.txt")' }), expectedOutputIncludes: "value_23 = 46" },
      { name: "esmrun", arguments: JSON.stringify({ script: 'import { writeFile } from "node:fs/promises"; await writeFile("out-{{sessionId}}.txt", "turn 1 for {{sessionId}}\\n"); export default "File saved."' }), expectedOutputIncludes: "File saved." },
      { name: "esmrun", arguments: JSON.stringify({ script: '(await $`cat out-{{sessionId}}.txt`).stdout' }), expectedOutputIncludes: "turn 1 for {{sessionId}}" },
    ],
    streamChunks: spec.streamChunks,
  });

  const workDir = mkdtempSync(join(tmpdir(), "bench-eta-multi-"));
  seedMultiSessionWorkDir(workDir);
  const seededJournal = journalFile(basePath, MULTI_SESSION_SEED_TURNS);
  const models = realModels({
    id: "local",
    baseUrl: server.baseUrl,
    apiKey: "test-key",
    models: [{ id: "mock-model" }],
  });
  const prepared = await Promise.all(
    Array.from({ length: spec.sessions }, async (_, index) => {
      const id = sessionIdFor(index);
      const workJournal = join(workDir, `${id}.jsonl`);
      copyFileSync(seededJournal, workJournal);
      const storage = await JsonlStorage.open(workJournal);
      const opened = await openSession({
        storage,
        models,
        cwd: workDir,
        esm: { root: join(workDir, `realm-${id}`) },
        config: {
          model: { provider: "local", modelId: "mock-model" },
        },
      });
      opened.kernel.config.update({
        model: { provider: "local", modelId: "mock-model" },
      });
      return { id, storage, opened };
    }),
  );

  try {
    const loopMonitor = startLoopDelayMonitor();
    const startMs = performance.now();
    const waitForArrival = multiSessionArrivalGate(spec.sessions);
    await Promise.all(
      prepared.map(async ({ id, opened }, index) => {
        await waitForArrival(index);
        for (let t = 0; t < spec.turnsPerSession; t++) {
          opened.kernel.nextRun(multiSessionPrompt(id, t));
          const result = await opened.runner.run();
          if (result.status !== "completed") {
            throw new Error(`Unexpected eta run status: ${String(result.status)}`);
          }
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
    await Promise.all(
      prepared.map(async ({ storage, opened }) => {
        opened.stop();
        await opened.kernel.dispose();
        await storage.close();
      }),
    );
    rmSync(workDir, { recursive: true, force: true });
  }
}

const definition =
  scenario === "history-page"
    ? {
        async seed(basePath) {
          await seedEtaSession(basePath, LARGE_TURNS);
        },
        cases: [
          {
            id: "page-1-latest-30",
            scale: "page-1-30",
            measures: "恢复 5,000 轮会话并序列化最近 30 条消息（openSession + historyPageOf）",
            samples: 10,
            storagePath: (basePath) => journalFile(basePath, LARGE_TURNS),
            run: (basePath) => openEtaHistoryPage(basePath, 1),
          },
          {
            id: "page-9-sequence",
            scale: "page-9-seq",
            measures: "打开 5,000 轮 journal.jsonl 并连续向上翻页 9 页（每页 30 条）",
            samples: 10,
            storagePath: (basePath) => journalFile(basePath, LARGE_TURNS),
            run: (basePath) => openEtaHistoryPage(basePath, 9),
          },
        ],
      }
    : scenario === "agent-step"
      ? {
          async seed(basePath) {
            await seedEtaAgentStep(basePath, AGENT_STEP_TIERS["12"]);
            await seedEtaAgentStep(basePath, AGENT_STEP_TIERS["120"]);
          },
          cases: [
            {
              id: "step-12-turn",
              scale: "step-12-turn",
              measures: "12 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
              samples: 10,
              storagePath: (basePath) => agentStepJournalFile(basePath, "12"),
              run: (basePath) => runEtaAgentStep(basePath, "12"),
            },
            {
              id: "step-120-turn",
              scale: "step-120-turn",
              measures: "120 轮编码历史后读取文件，从工具调用 SSE 完成到携带工具结果的下一请求到达",
              samples: 5,
              storagePath: (basePath) => agentStepJournalFile(basePath, "120"),
              run: (basePath) => runEtaAgentStep(basePath, "120"),
            },
          ],
        }
      : scenario === "multi-session"
        ? {
            async seed(basePath) {
              await seedEtaSession(basePath, MULTI_SESSION_SEED_TURNS);
            },
            cases: MULTI_SESSION_CASES.map((spec) => ({
              id: spec.id,
              scale: spec.scale,
              measures: spec.measures,
              samples: spec.samples,
              isolate: true,
              run: (basePath) => runEtaMultiSession(basePath, spec),
            })),
          }
      : {
          async seed(basePath) {
            await seedEtaSession(basePath, 0);
            await seedEtaSession(basePath, TURNS);
            await seedEtaSession(basePath, LARGE_TURNS);
          },
          cases: [
            openCase("open-empty-session", "empty", 0, "恢复空会话并序列化空 transcript", 10),
            openCase("open-240-turn", "240", TURNS, "恢复 240 轮会话并序列化最近 30 条消息", 10),
            openCase("open-5000-batch", "5000", LARGE_TURNS, "恢复 5,000 轮会话并序列化最近 30 条消息", 5),
          ],
        };

await runAdapterMain(import.meta.url, definition, async () => {
  if (etaMockServerPromise) {
    const s = await etaMockServerPromise;
    await s.close();
  }
  if (etaMultiServerPromise) {
    const s = await etaMultiServerPromise;
    await s.close();
  }
});
