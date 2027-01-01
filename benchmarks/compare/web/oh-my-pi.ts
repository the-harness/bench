import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CompareAdapterSpec } from "../types.ts";
import { runWebStreamBench } from "./runner.ts";

const ENTRY_SOURCE = `
import React from "react";
import { createRoot } from "react-dom/client";
import { Transcript } from "./src/components/transcript/Transcript";
import { GuestClient } from "./src/lib/client";
import { useGuestSnapshot } from "./src/lib/use-guest";
import { COLLAB_PROTO, formatCollabLink } from "./src/lib/link";
import "./src/styles/tokens.css";
import "./src/styles/base.css";
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

const client = new GuestClient(formatCollabLink("ws://localhost:7466", "AAAAAAAAAAAAAAAAAAAAAA", new Uint8Array(32)), "bench");
const apply = (frame: any) => client.applyFrameForTest(frame, { flush: false });
const event = (value: any) => apply({ t: "event", event: value });
let parentId: string | null = null;
let messageSeq = 0;
const entry = (id: string, message: any) => { apply({ t: "entry", entry: { type: "message", id, parentId, timestamp: new Date().toISOString(), message } }); parentId = id; };
let message: any;
let toolId = "";
let toolName = "";
let toolArgs: any = {};
let awaitingAssistant = false;
const newMessage = () => ({ role: "assistant", content: [] as any[], model: "bench", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "stop", timestamp: Date.now() });
function finishMessage() {
  event({ type: "message_end", message: structuredClone(message) });
  entry("assistant-" + (++messageSeq), structuredClone(message));
}
function update() { event({ type: "message_update", message: structuredClone(message) }); }
function reset() {
  parentId = null; messageSeq = 0; awaitingAssistant = false;
  apply({ t: "welcome", proto: COLLAB_PROTO, header: { type: "session", id: "bench", cwd: "/workspace", timestamp: new Date().toISOString() }, state: { isStreaming: false, queuedMessageCount: 0, sessionName: "bench", cwd: "/workspace", model: { id: "bench", name: "bench", provider: "bench", contextWindow: 200000 }, thinkingLevel: "medium", participants: [] }, agents: [], entryCount: 0 });
  entry("user", { role: "user", content: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.", timestamp: Date.now() });
  message = newMessage();
  toolId = "";
  event({ type: "agent_start" });
  event({ type: "turn_start" });
  event({ type: "message_start", message: structuredClone(message) });
}
function App() {
  const snap = useGuestSnapshot(client);
  return React.createElement(Transcript, { entries: snap.entries, stream: snap.stream, streamDone: snap.streamDone, activeTools: snap.activeTools, working: snap.working, phase: snap.phase });
}
createRoot(document.getElementById("app")!).render(React.createElement(App));
(window as any).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: ".tr-root", chunks, toolOutput, sentinel,
      onStart: reset,
      onChunk(chunk) {
        if (chunk.type === "thinking_delta" || chunk.type === "text_delta") {
          if (awaitingAssistant) {
            awaitingAssistant = false; message = newMessage();
            event({ type: "turn_start" });
            event({ type: "message_start", message: structuredClone(message) });
          }
          const type = chunk.type === "thinking_delta" ? "thinking" : "text";
          const field = type === "thinking" ? "thinking" : "text";
          let block = message.content.at(-1);
          if (!block || block.type !== type) { block = { type, [field]: "" }; message.content.push(block); }
          block[field] += chunk.delta;
          update();
        } else if (chunk.type === "tool_call_start") {
          toolId = chunk.id; toolName = chunk.name; toolArgs = {};
          message.content.push({ type: "toolCall", id: toolId, name: toolName, arguments: toolArgs });
          update();
        } else if (chunk.type === "tool_call_end") {
          toolArgs = JSON.parse(chunk.arguments);
          message.content.at(-1).arguments = toolArgs;
          update();
          message.stopReason = "toolUse";
          finishMessage();
          event({ type: "tool_execution_start", toolCallId: toolId, toolName, args: toolArgs });
        }
      },
      onToolResult(_chunk, output) {
        const result = { content: [{ type: "text", text: output }] };
        const toolMessage = { role: "toolResult", toolCallId: toolId, toolName, ...result, isError: false, timestamp: Date.now() };
        event({ type: "tool_execution_end", toolCallId: toolId, toolName, result, isError: false });
        event({ type: "message_start", message: toolMessage });
        event({ type: "message_end", message: toolMessage });
        entry("tool-result-" + toolId, toolMessage);
        event({ type: "turn_end" });
        awaitingAssistant = true;
      },
      onFinish() {
        if (!awaitingAssistant) finishMessage();
        event({ type: "turn_end" });
        event({ type: "agent_end" });
      },
    });
  },
};
`;

export const OH_MY_PI_WEB_ADAPTER: CompareAdapterSpec = {
  id: "oh-my-pi",
  name: "oh-my-pi (collab-web Transcript)",
  runtime: "Chromium + production guest frame projection (React)",
  storage: "none (component replay)",
  note: "Native browser guest Transcript and GuestClient frame projection; preserves animation-frame batching. Worker peak RSS excludes Chromium.",
  submodulePath: "references/oh-my-pi",
  isPrepared: ({ root }) => existsSync(join(root, "references/oh-my-pi/node_modules")),
  prepare({ root, exec }) {
    exec("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: join(root, "references/oh-my-pi"), timeoutMs: 600_000 });
  },
  run({ root, samplesOverride }) {
    const repoRoot = join(root, "references/oh-my-pi");
    return runWebStreamBench({
      id: "oh-my-pi",
      appRoot: join(repoRoot, "packages/collab-web"),
      fsAllowRoots: [repoRoot, root],
      entryExt: ".tsx",
      entrySource: ENTRY_SOURCE,
      readySelector: ".tr-root",
      smoothingOff: { note: "关闭平滑显示，原生减少动态效果停用 CSS 动画；保留原生帧合并与增量 Markdown" },
    }, { samplesOverride });
  },
};
