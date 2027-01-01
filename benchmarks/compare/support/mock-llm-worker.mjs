import { createServer } from "node:http";
import { nativeBashEmptyOutputResult, nativeExecCommandEmptyOutputResult } from "./multi-session.mjs";

const LISTEN_BACKLOG = 2048;
const SESSION_TAG_RE = /\[session:([^\]]+)\]/;
const NATIVE_OUTPUT_PREFIX = "\nOutput:\n";

let config = {
  model: "bench-model",
  toolName: "noop_tool",
  toolArguments: "{}",
  toolSequence: null,
  streamChunks: 1,
  expectedOutputIncludes: undefined,
  expectedHistoryText: undefined,
  waitForNativeCommands: false,
};
let totalRequests = 0;
let transitionsMs = [];
const sessions = new Map();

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

function extractSessionId(rawBody, req) {
  const headerId = req.headers["x-session-id"];
  if (typeof headerId === "string" && headerId.length > 0) return headerId;
  const match = SESSION_TAG_RE.exec(rawBody);
  if (match?.[1]) return match[1];
  return "default";
}

function sendSseHeaders(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
}

function resolveToolCall(turn, sessionId) {
  const entry =
    Array.isArray(config.toolSequence) && config.toolSequence.length > 0
      ? config.toolSequence[turn % config.toolSequence.length]
      : { name: config.toolName, arguments: config.toolArguments, expectedOutputIncludes: config.expectedOutputIncludes };
  const rawArgs = typeof entry.arguments === "string" ? entry.arguments : JSON.stringify(entry.arguments ?? {});
  const args = rawArgs.replaceAll("{{sessionId}}", sessionId).replaceAll("{{turn}}", String(turn));
  return { name: entry.name, arguments: args, classifyNativeBashEmptyOutput: entry.classifyNativeBashEmptyOutput === true, expectedOutputIncludes: entry.expectedOutputIncludes?.replaceAll("{{sessionId}}", sessionId).replaceAll("{{turn}}", String(turn)) };
}

function readToolResult(body, state, isResponses) {
  const messages = isResponses ? body.input : body.messages;
  const result = Array.isArray(messages)
    ? messages.findLast((message) => isResponses
      ? message.type === "function_call_output" && message.call_id === state.pendingCallId
      : message.role === "tool" && message.tool_call_id === state.pendingCallId)
    : undefined;
  if (!result) return undefined;
  const content = isResponses ? result.output : result.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function validateToolResult(text, state, requireNativeExit) {
  if (text === undefined) return `Missing result for ${state.pendingCallId}`;
  const unsuccessfulCommand = state.pendingTool.name === "exec_command"
    && (/^(?:Process running with session ID \d+|Process exited with code (?!0\b)-?\d+)/m.test(text)
      || (requireNativeExit && !/^Process exited with code 0\s*$/m.test(text)));
  if (!text.trim() || unsuccessfulCommand || /(?:^|\n)(?:Error:|Tool execution failed|Error executing tool)|ERROR: Tool execution failed|"isError"\s*:\s*true/i.test(text)) {
    return `Failed ${state.pendingTool.name} result: ${text.slice(0, 200)}`;
  }
  if (state.pendingTool.expectedOutputIncludes && !text.includes(state.pendingTool.expectedOutputIncludes)) {
    return `Unexpected ${state.pendingTool.name} result: ${text.slice(0, 200)}`;
  }
  return undefined;
}

function sendChatToolCallSse(res, step, toolCall, onEnded) {
  sendSseHeaders(res);
  const base = {
    id: `chatcmpl-bench-${String(step)}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000 + step,
    model: config.model,
  };
  res.write(
    sseChunk({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: "Calling tool.",
            tool_calls: [
              {
                index: 0,
                id: `call_bench_${String(step)}`,
                type: "function",
                function: { name: toolCall.name, arguments: toolCall.arguments },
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

function sendChatDoneSse(res, step) {
  sendSseHeaders(res);
  const base = {
    id: `chatcmpl-bench-${String(step)}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000 + step,
    model: config.model,
  };
  for (let i = 0; i < config.streamChunks; i++) {
    res.write(
      sseChunk({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              ...(i === 0 ? { role: "assistant" } : {}),
              content: i === 0 ? "Done " : `c${String(i)} `,
            },
            finish_reason: null,
          },
        ],
      }),
    );
  }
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

function writeResponsesEvent(res, type, fields) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

function sendResponsesToolCallSse(res, step, toolCall, onEnded) {
  sendSseHeaders(res);
  const id = `resp-${String(step)}`;
  const item = {
    type: "function_call",
    id: `fc-${String(step)}`,
    call_id: `call_${String(step)}`,
    name: toolCall.name,
    arguments: toolCall.arguments,
  };
  writeResponsesEvent(res, "response.created", { response: { id } });
  writeResponsesEvent(res, "response.output_item.done", { item });
  writeResponsesEvent(res, "response.completed", {
    response: { id, end_turn: false, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  });
  res.end(onEnded);
}

function sendResponsesDoneSse(res, step) {
  sendSseHeaders(res);
  const id = `resp-${String(step)}`;
  const item = {
    type: "message",
    role: "assistant",
    id: `msg-${String(step)}`,
    phase: "final_answer",
  };
  writeResponsesEvent(res, "response.created", { response: { id } });
  writeResponsesEvent(res, "response.output_item.added", { item: { ...item, content: [] } });
  const chunks = Array.from({ length: config.streamChunks }, (_, i) => i === 0 ? "Done " : `c${String(i)} `);
  for (const delta of chunks) {
    writeResponsesEvent(res, "response.output_text.delta", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta,
    });
  }
  writeResponsesEvent(res, "response.output_item.done", {
    item: { ...item, content: [{ type: "output_text", text: chunks.join("") }] },
  });
  writeResponsesEvent(res, "response.completed", {
    response: { id, end_turn: true, usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 } },
  });
  res.end();
}

const server = createServer((req, res) => {
  void (async () => {
    const arrivedAt = performance.now();
    const url = req.url ?? "/";

    if (req.method === "POST" && url === "/_reset") {
      const raw = await readRequestBody(req);
      const parsed = raw.length > 0 ? JSON.parse(raw) : {};
      config = {
        model: parsed.model ?? "bench-model",
        toolName: parsed.toolName ?? "noop_tool",
        toolArguments: parsed.toolArguments ?? "{}",
        toolSequence: Array.isArray(parsed.toolSequence) ? parsed.toolSequence : null,
        expectedOutputIncludes: parsed.expectedOutputIncludes,
        expectedHistoryText: parsed.expectedHistoryText,
        waitForNativeCommands: parsed.waitForNativeCommands === true,
        streamChunks: typeof parsed.streamChunks === "number" && parsed.streamChunks > 0 ? parsed.streamChunks : 1,
      };
      totalRequests = 0;
      transitionsMs = [];
      sessions.clear();
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        connection: "close",
      });
      res.end(body);
      return;
    }

    if (req.method === "GET" && url === "/_stats") {
      const body = JSON.stringify({
        totalRequests,
        transitionsMs,
        sessions: [...sessions].map(([id, state]) => ({
          id,
          requests: state.requests,
          toolPolls: state.toolPolls,
          completedToolCalls: state.completedToolCalls,
          toolValidationFailures: state.toolValidationFailures,
          nativeFailures: state.nativeFailures,
        })),
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        connection: "close",
      });
      res.end(body);
      return;
    }

    if (req.method === "POST" && url === "/_shutdown") {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ ok: true }), () => {
        server.closeAllConnections();
        server.close(() => process.exit(0));
      });
      return;
    }

    const isChat = req.method === "POST" && url.endsWith("/chat/completions");
    const isResponses = req.method === "POST" && url.endsWith("/responses");
    if (!isChat && !isResponses) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const rawBody = await readRequestBody(req);
    totalRequests += 1;
    const sessionId = extractSessionId(rawBody, req);
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        requests: 0,
        turn: 0,
        toolPolls: 0,
        pendingTool: null,
        pendingOutput: [],
        lastResponseEndedMs: 0,
        completedToolCalls: 0,
        toolValidationFailures: [],
        nativeFailures: [],
      };
      sessions.set(sessionId, state);
    }
    state.requests += 1;
    const step = state.requests;
    if (step === 1 && config.expectedHistoryText) {
      const body = JSON.parse(rawBody);
      const messages = isResponses ? body.input : body.messages;
      const expectedMarkers = [config.expectedHistoryText].flat();
      const history = JSON.stringify(messages ?? []);
      if (!expectedMarkers.every((text) => history.includes(JSON.stringify(text).slice(1, -1)))) {
        state.toolValidationFailures.push("First request did not carry the seeded conversation");
      }
    }

    if (state.pendingTool !== null) {
      let text = readToolResult(JSON.parse(rawBody), state, isResponses);
      const nativeCommand = isResponses && config.waitForNativeCommands && state.pendingTool.name === "exec_command";
      if (nativeCommand && text !== undefined) {
        const outputStart = text.indexOf(NATIVE_OUTPUT_PREFIX);
        if (outputStart >= 0) state.pendingOutput.push(text.slice(outputStart + NATIVE_OUTPUT_PREFIX.length));
        const running = /^Process running with session ID (\d+)\s*$/m.exec(text);
        if (running) {
          state.toolPolls += 1;
          state.pendingCallId = `call_${String(step)}`;
          sendResponsesToolCallSse(res, step, {
            name: "write_stdin",
            arguments: JSON.stringify({ session_id: Number(running[1]), chars: "", yield_time_ms: 10_000 }),
          });
          return;
        }
        const status = outputStart < 0 ? text : text.slice(0, outputStart);
        text = `${status}${NATIVE_OUTPUT_PREFIX}${state.pendingOutput.join("")}`;
      }
      const failure = validateToolResult(text, state, nativeCommand);
      if (failure) {
        if (!isResponses && state.pendingTool.classifyNativeBashEmptyOutput && state.turn === 2
          && step === 6 && state.pendingCallId === "call_bench_5" && state.toolPolls === 0
          && state.completedToolCalls === 2 && state.toolValidationFailures.length === 0
          && state.pendingTool.name === "run_code"
          && state.pendingTool.expectedOutputIncludes === `turn 1 for ${sessionId}`) {
          let input;
          try { input = JSON.parse(state.pendingTool.arguments); } catch {}
          const command = `cat out-${sessionId}.txt`;
          const result = nativeBashEmptyOutputResult(text);
          if (result && input?.description === "Benchmark bash"
            && Object.keys(input).sort().join(",") === "code,description"
            && input.code === `console.log(await tools.bash(${JSON.stringify({ command })}));`) {
            state.nativeFailures.push({ reason: "native-bash-empty-output", sessionId,
              toolCallId: state.pendingCallId, command, rawResult: text, result, validationFailure: failure });
          }
        } else if (isResponses && state.pendingTool.classifyNativeBashEmptyOutput
          && state.toolPolls === 0 && state.pendingTool.name === "exec_command") {
          const expected = state.turn === 0 && step === 2 && state.pendingCallId === "call_1"
            ? { command: "cat seed.txt", outputIncludes: "value_23 = 46" }
            : state.turn === 2 && step === 6 && state.pendingCallId === "call_5"
              ? { command: `cat out-${sessionId}.txt`, outputIncludes: `turn 1 for ${sessionId}` }
              : undefined;
          if (expected && state.pendingTool.expectedOutputIncludes === expected.outputIncludes) {
            let input;
            try { input = JSON.parse(state.pendingTool.arguments); } catch {}
            const result = nativeExecCommandEmptyOutputResult(text);
            const keys = input && typeof input === "object" && !Array.isArray(input)
              ? Object.keys(input).sort().join(",") : "";
            if (result && (keys === "cmd" || keys === "cmd,max_output_tokens") && input.cmd === expected.command) {
              state.nativeFailures.push({ reason: "native-bash-empty-output", sessionId,
                toolCallId: state.pendingCallId, command: expected.command, rawResult: text, result, validationFailure: failure });
            }
          }
        }
        state.toolValidationFailures.push(failure);
      } else state.completedToolCalls += 1;
      if (state.lastResponseEndedMs > 0) {
        transitionsMs.push(arrivedAt - state.lastResponseEndedMs);
      }
      state.pendingTool = null;
      state.pendingOutput = [];
      state.turn += 1;
      if (isResponses) {
        sendResponsesDoneSse(res, step);
      } else {
        sendChatDoneSse(res, step);
      }
      return;
    }

    const toolCall = resolveToolCall(state.turn, sessionId);
    state.pendingTool = toolCall;
    state.pendingCallId = isResponses ? `call_${String(step)}` : `call_bench_${String(step)}`;
    const onEnded = () => {
      state.lastResponseEndedMs = performance.now();
    };
    if (isResponses) {
      sendResponsesToolCallSse(res, step, toolCall, onEnded);
    } else {
      sendChatToolCallSse(res, step, toolCall, onEnded);
    }
  })();
});

server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;

server.listen(0, "127.0.0.1", LISTEN_BACKLOG, () => {
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock LLM worker");
  }
  process.stdout.write(`${JSON.stringify({ baseUrl: `http://127.0.0.1:${String(addr.port)}/v1` })}\n`);
});


// A terminated benchmark must release its mock server along with its other resources.
process.stdin.once("end", () => process.exit(0));
process.stdin.resume();
