import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

export const MULTI_SESSION_MAX_SESSIONS = 256;
export const MULTI_SESSION_STRESS_ARRIVAL_MS = 50;
export const MULTI_SESSION_SEED_TURNS = 20;
export const MULTI_SESSION_SYSTEM_PROMPT = "You are a helpful coding assistant.";
export const MULTI_SESSION_SEED_FILE_NAME = "seed.txt";
export const MULTI_SESSION_SEED_FILE_CONTENT = Array.from(
  { length: 24 },
  (_, i) => `line ${String(i + 1)}: export const value_${String(i)} = ${String(i * 2)};`,
).join("\n") + "\n";

export function seedMultiSessionWorkDir(workDir) {
  writeFileSync(join(workDir, MULTI_SESSION_SEED_FILE_NAME), MULTI_SESSION_SEED_FILE_CONTENT, "utf8");
}

export function multiSessionArrivalGate(sessions) {
  const immediate = Promise.resolve();
  if (sessions < MULTI_SESSION_MAX_SESSIONS) return () => immediate;

  const arrivals = [immediate];
  return (index) => {
    while (arrivals.length <= index) {
      // Chain timers so a stalled event loop cannot release overdue arrivals together.
      arrivals.push(arrivals.at(-1).then(() => delay(MULTI_SESSION_STRESS_ARRIVAL_MS)));
    }
    return arrivals[index];
  };
}

export function multiSessionToolSequence({
  readName = "read",
  writeName = "write",
  bashName = "bash",
  readPath = MULTI_SESSION_SEED_FILE_NAME,
  writePath = "out-{{sessionId}}.txt",
  bashKey = "command",
  bashCommand = "cat out-{{sessionId}}.txt",
} = {}) {
  return [
    { name: readName, arguments: JSON.stringify({ path: readPath }), expectedOutputIncludes: "value_23 = 46" },
    {
      name: writeName,
      arguments: JSON.stringify({ path: writePath, content: "turn {{turn}} for {{sessionId}}\n" }),
    },
    { name: bashName, arguments: JSON.stringify({ [bashKey]: bashCommand }), expectedOutputIncludes: "turn 1 for {{sessionId}}" },
  ];
}

export function multiSessionPrompt(id, turn) {
  const tasks = [
    "Read seed.txt and summarize its exported values.",
    `Write exactly "turn 1 for ${id}\\n" to out-${id}.txt.`,
    `Run cat out-${id}.txt to verify the saved content.`,
  ];
  return `[session:${id}] ${tasks[turn % tasks.length]}`;
}

export function validateMultiSessionFiles(workDir, sessionIds) {
  for (const id of sessionIds) {
    const content = readFileSync(join(workDir, `out-${id}.txt`), "utf8");
    if (content !== `turn 1 for ${id}\n`) {
      throw new Error(`Unexpected saved file content for ${id}: ${JSON.stringify(content)}`);
    }
  }
}

export const MULTI_SESSION_CASES = [
  {
    id: "concurrent-1-session",
    scale: "multi-1",
    sessions: 1,
    turnsPerSession: 3,
    streamChunks: 100,
    samples: 5,
    measures: "1 个 session 执行（3 轮 read/write/bash+reply，每轮 100 text_delta chunks，独立 Mock LLM 进程）",
  },
  {
    id: "concurrent-5-sessions",
    scale: "multi-5",
    sessions: 5,
    turnsPerSession: 3,
    streamChunks: 100,
    samples: 5,
    measures: "5 个 session 并发执行（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，独立 Mock LLM 进程）",
  },
  {
    id: "concurrent-32-sessions",
    scale: "multi-32",
    sessions: 32,
    turnsPerSession: 3,
    streamChunks: 100,
    samples: 3,
    measures: "32 个 session 并发执行（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，独立 Mock LLM 进程）",
  },
  {
    id: "concurrent-256-sessions",
    scale: "multi-256",
    sessions: 256,
    turnsPerSession: 3,
    streamChunks: 100,
    samples: 3,
    measures: `256 个 session 每 ${MULTI_SESSION_STRESS_ARRIVAL_MS} ms 提交一个（每 session 3 轮 read/write/bash+reply，每轮 100 text_delta chunks，独立 Mock LLM 进程）`,
  },
];

export function sessionIdFor(index) {
  return `bench-multi-${String(index).padStart(4, "0")}`;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function startLoopDelayMonitor() {
  try {
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    return {
      stop() {
        h.disable();
        return {
          loopDelayP99Ms: h.percentile(99) / 1e6,
          loopDelayMaxMs: h.max / 1e6,
        };
      },
    };
  } catch {
    return {
      stop() {
        return { loopDelayP99Ms: 0, loopDelayMaxMs: 0 };
      },
    };
  }
}

export function nativeBashEmptyOutputResult(text) {
  if (typeof text !== "string") return undefined;
  const match = /^<ptc_console>\n([^\n]+)\n<\/ptc_console>\nNo return value\.$/.exec(text);
  if (!match) return undefined;
  let result;
  try { result = JSON.parse(match[1]); } catch { return undefined; }
  const keys = (value, expected) => value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
  if (!keys(result, ["status", "isError", "output", "data", "truncation"])
    || !keys(result.data, ["status", "exitCode"]) || !keys(result.truncation, ["truncated"])
    || result.status !== "complete" || result.isError !== false || result.output !== "(no output)"
    || result.data.status !== "complete" || result.data.exitCode !== 0 || result.truncation.truncated !== false
    || JSON.stringify(result) !== match[1]) return undefined;
  return result;
}

export function nativeExecCommandEmptyOutputResult(text) {
  if (typeof text !== "string") return undefined;
  const match = /^(?:Chunk ID: [0-9a-f]+\n)?Wall time: \d+(?:\.\d+)? seconds\nProcess exited with code 0\n(?:Original token count: 0\n)?Output:\n$/.exec(text);
  if (!match) return undefined;
  return { exitCode: 0, output: "" };
}

export function summarizeMultiSession({
  durationMs,
  sessions,
  turnsPerSession,
  stats,
  loopDelayP99Ms,
  loopDelayMaxMs,
  allowNativeBashEmptyOutput = false,
  expectedSessionIds,
}) {
  if (stats.sessions?.length !== sessions) throw new Error(`Expected ${sessions} distinct sessions`);
  if (expectedSessionIds && (expectedSessionIds.length !== sessions || new Set(expectedSessionIds).size !== sessions
    || new Set(stats.sessions.map((session) => session.id)).size !== sessions
    || stats.sessions.some((session) => !expectedSessionIds.includes(session.id)))) {
    throw new Error("Unexpected multi-session identities");
  }
  const nativeFailures = [];
  let toolPolls = 0;
  for (const session of stats.sessions) {
    const polls = session.toolPolls ?? 0;
    const failures = session.nativeFailures ?? [];
    const expectedCommand = `cat out-${session.id}.txt`;
    const isClassifiedFailure = (nf, vf) => {
      if (!nf || nf.reason !== "native-bash-empty-output" || nf.sessionId !== session.id) return false;
      const ptc = nativeBashEmptyOutputResult(nf.rawResult);
      if (ptc !== undefined) {
        return nf.toolCallId === "call_bench_5" && nf.command === expectedCommand
          && JSON.stringify(ptc) === JSON.stringify(nf.result)
          && nf.validationFailure === `Unexpected run_code result: ${nf.rawResult.slice(0, 200)}`
          && vf === nf.validationFailure;
      }
      const exec = nativeExecCommandEmptyOutputResult(nf.rawResult);
      if (exec !== undefined) {
        const validCall = (nf.toolCallId === "call_1" && nf.command === "cat seed.txt")
          || (nf.toolCallId === "call_5" && nf.command === expectedCommand);
        return validCall && JSON.stringify(exec) === JSON.stringify(nf.result)
          && nf.validationFailure === `Unexpected exec_command result: ${nf.rawResult.slice(0, 200)}`
          && vf === nf.validationFailure;
      }
      return false;
    };
    const classified = allowNativeBashEmptyOutput && turnsPerSession === 3 && polls === 0
      && failures.length > 0 && failures.length === session.toolValidationFailures.length
      && failures.every((nf, index) => isClassifiedFailure(nf, session.toolValidationFailures[index]));
    if (!Number.isSafeInteger(polls) || polls < 0 || session.requests !== turnsPerSession * 2 + polls
      || session.completedToolCalls !== turnsPerSession - (classified ? failures.length : 0)
      || (session.toolValidationFailures.length > 0 && !classified) || (failures.length > 0 && !classified)) {
      throw new Error(`Invalid multi-session tool round trips: ${JSON.stringify(session)}`);
    }
    if (classified) nativeFailures.push(failures[0]);
    toolPolls += polls;
  }
  const expectedRequests = sessions * turnsPerSession * 2 + toolPolls;
  if (stats.totalRequests !== expectedRequests) {
    throw new Error(
      `Expected ${String(expectedRequests)} LLM requests, got ${String(stats.totalRequests)}`,
    );
  }
  if (stats.transitionsMs.length !== sessions * turnsPerSession
    || stats.transitionsMs.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new Error("Missing or invalid tool transition timings");
  }
  if (nativeFailures.length > 0) {
    return { failure: { reason: "native-bash-empty-output", sessionIds: nativeFailures.map((failure) => failure.sessionId).sort() } };
  }
  const sorted = [...stats.transitionsMs].sort((a, b) => a - b);
  const totalTurns = sessions * turnsPerSession;
  const metrics = {
    durationMs,
    toolPolls,
    turnsPerSec: totalTurns / (durationMs / 1000),
    stepP50Ms: percentile(sorted, 50),
    stepP95Ms: percentile(sorted, 95),
    stepMaxMs: sorted.at(-1) ?? 0,
    loopDelayP99Ms,
    loopDelayMaxMs,
  };
  return {
    durationMs,
    ...metrics,
    metrics,
  };
}
