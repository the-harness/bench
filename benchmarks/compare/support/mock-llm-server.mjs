import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sendToolCallSse(res, model, toolName, toolArguments, onEnded) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const base = {
    id: "chatcmpl-bench-step-1",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model,
  };
  res.write(
    sseChunk({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: "Calling tool." }, finish_reason: null }],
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
                function: { name: toolName, arguments: toolArguments },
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
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end(onEnded);
}

function sendDoneSse(res, model) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const base = {
    id: "chatcmpl-bench-step-2",
    object: "chat.completion.chunk",
    created: 1_700_000_001,
    model,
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
      usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 },
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startMockOpenAiServer(defaults = {}) {
  let config = {
    model: defaults.model ?? "bench-model",
    toolName: defaults.toolName ?? "noop_tool",
    toolArguments: defaults.toolArguments ?? "{}",
    expectedOutputIncludes: defaults.expectedOutputIncludes,
    expectedHistoryText: defaults.expectedHistoryText,
  };
  let state = {
    stepCount: 0,
    tStep1ResponseEnded: 0,
    tStep2RequestArrived: 0,
    toolResultValid: false,
    historyValid: true,
    toolResultPreview: "",
  };

  const server = createServer((req, res) => {
    const path = req.url?.split("?", 1)[0];
    if (req.method !== "POST" || !path?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    void (async () => {
      const arrivedAt = performance.now();
      state.stepCount += 1;
      const step = state.stepCount;
      if (step === 2) {
        state.tStep2RequestArrived = arrivedAt;
      }
      const body = JSON.parse(await readRequestBody(req));
      const expectedMarkers = [config.expectedHistoryText ?? []].flat();
      if (expectedMarkers.length > 0) {
        const history = JSON.stringify(body.messages ?? []);
        state.historyValid &&= expectedMarkers.every((text) => history.includes(JSON.stringify(text).slice(1, -1)));
      }
      if (step === 2) {
        const result = body.messages?.findLast((message) => message.role === "tool" && message.tool_call_id === "call_bench_step_1");
        const content = typeof result?.content === "string" ? result.content : JSON.stringify(result?.content ?? "");
        state.toolResultPreview = content.slice(0, 1000);
        state.toolResultValid = !!result && content.includes(config.expectedOutputIncludes ?? "");
      }
      if (step === 1) {
        sendToolCallSse(res, config.model, config.toolName, config.toolArguments, () => {
          state.tStep1ResponseEnded = performance.now();
        });
        return;
      }
      if (step === 2) {
        sendDoneSse(res, config.model);
        return;
      }
      res.writeHead(500);
      res.end("Unexpected step");
    })();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local mock OpenAI server");
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
    reset(overrides = {}) {
      config = {
        model: overrides.model ?? defaults.model ?? "bench-model",
        toolName: overrides.toolName ?? defaults.toolName ?? "noop_tool",
        toolArguments: overrides.toolArguments ?? defaults.toolArguments ?? "{}",
        expectedOutputIncludes: overrides.expectedOutputIncludes ?? defaults.expectedOutputIncludes,
        expectedHistoryText: overrides.expectedHistoryText ?? defaults.expectedHistoryText,
      };
      state = {
        stepCount: 0,
        tStep1ResponseEnded: 0,
        tStep2RequestArrived: 0,
        toolResultValid: false,
        historyValid: true,
        toolResultPreview: "",
      };
    },
    transitionMs() {
      if (state.stepCount !== 2) {
        throw new Error(`Expected 2 LLM requests, got ${String(state.stepCount)}`);
      }
      if (state.tStep1ResponseEnded === 0 || state.tStep2RequestArrived === 0) {
        throw new Error("Missing step transition timestamps on mock OpenAI server");
      }
      if (!state.historyValid) throw new Error("An LLM request did not carry the seeded conversation");
      if (!state.toolResultValid) throw new Error(`Second LLM request did not contain the expected tool result: ${state.toolResultPreview}`);
      return state.tStep2RequestArrived - state.tStep1ResponseEnded;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startOutOfProcessMockOpenAiServer(defaults = {}) {
  const workerPath = join(dirname(fileURLToPath(import.meta.url)), "mock-llm-worker.mjs");
  const nodeBin = process.env.BENCH_NODE_BIN || "node";
  const child = spawn(nodeBin, [workerPath], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const rl = createInterface({ input: child.stdout });
  const baseUrl = await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    const onExit = (code) => reject(new Error(`mock-llm-worker exited early (${String(code)})`));
    child.once("error", onError);
    child.once("exit", onExit);
    rl.once("line", (line) => {
      child.off("error", onError);
      child.off("exit", onExit);
      rl.close();
      resolve(JSON.parse(line).baseUrl);
    });
  });
  const controlBase = baseUrl.replace(/\/v1$/, "");
  const reset = async (overrides = {}) => {
    const res = await fetch(`${controlBase}/_reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: overrides.model ?? defaults.model ?? "bench-model",
        toolName: overrides.toolName ?? defaults.toolName ?? "noop_tool",
        toolArguments: overrides.toolArguments ?? defaults.toolArguments ?? "{}",
        expectedOutputIncludes: overrides.expectedOutputIncludes ?? defaults.expectedOutputIncludes,
        expectedHistoryText: overrides.expectedHistoryText ?? defaults.expectedHistoryText,
        toolSequence: overrides.toolSequence ?? defaults.toolSequence ?? null,
        streamChunks: overrides.streamChunks ?? defaults.streamChunks ?? 1,
        waitForNativeCommands: overrides.waitForNativeCommands ?? defaults.waitForNativeCommands ?? false,
      }),
    });
    if (!res.ok) throw new Error(`mock-llm-worker /_reset failed: ${String(res.status)}`);
  };
  await reset();
  return {
    baseUrl,
    reset,
    async stats() {
      const res = await fetch(`${controlBase}/_stats`);
      if (!res.ok) throw new Error(`mock-llm-worker /_stats failed: ${String(res.status)}`);
      return res.json();
    },
    async close() {
      try {
        await fetch(`${controlBase}/_shutdown`, { method: "POST" });
      } catch {
        child.kill();
      }
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.killed) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
      });
    },
  };
}
