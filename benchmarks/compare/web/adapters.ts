import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin, UserConfig } from "vite-plus";
import type { CompareAdapterSpec } from "../types.ts";
import { runWebStreamBench, type WebSmoothingOff } from "./runner.ts";

interface WebAdapterDescriptor {
  readonly id: string;
  readonly name: string;
  readonly runtime: string;
  readonly submodulePath: string;
  readonly appSubdir: string;
  readonly viteConfigSubpath?: string;
  readonly vitePlugins?: (appRoot: string) => Promise<readonly Plugin[]> | readonly Plugin[];
  readonly viteResolve?: (appRoot: string, repoRoot: string) => UserConfig["resolve"];
  readonly entryExt: ".ts" | ".tsx";
  readonly prepareCommand: readonly [string, readonly string[]];
  readonly readySelector?: string;
  readonly entrySource: string;
  readonly smoothingOff: (repoRoot: string) => WebSmoothingOff;
}

const T3CODE_ENTRY_SOURCE = `
import "./src/index.css";
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessagesTimeline } from "./src/components/chat/MessagesTimeline.tsx";
import { useTimelineFollow } from "./src/components/chat/useTimelineFollow.ts";
import { initializeI18n } from "./src/i18n/initializeI18n.ts";
import { I18nProvider } from "./src/i18n/I18nProvider.tsx";
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

initializeI18n(() => {});

let setStateExtern: ((updater: (prev: { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; status: "inProgress" | "completed"; detail?: string } }) => { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; status: "inProgress" | "completed"; detail?: string } }) => void) | undefined;

function BenchApp() {
  const listRef = useRef(null);
  const [state, setState] = useState<{ text: string; thinking: string; working: boolean; tool?: { id: string; name: string; status: "inProgress" | "completed"; detail?: string } }>({ text: "", thinking: "", working: false });
  setStateExtern = setState;

  const entries = [
    {
      id: "bench-turn-user",
      kind: "message",
      createdAt: "2026-12-03T00:00:00.000Z",
      message: {
        id: "bench-turn-user",
        role: "user",
        text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.",
        createdAt: "2026-12-03T00:00:00.000Z",
      },
    },
    ...(state.tool
      ? [
          {
            id: "bench-turn-work",
            kind: "work",
            createdAt: "2026-12-03T00:00:00.500Z",
            entry: {
              id: state.tool.id,
              createdAt: "2026-12-03T00:00:00.500Z",
              label: state.tool.name,
              tone: "tool",
              itemType: "command_execution",
              detail: state.tool.detail,
              toolLifecycleStatus: state.tool.status,
            },
          },
        ]
      : []),
    ...(state.text || state.thinking
      ? [
          {
            id: "bench-turn-assistant",
            kind: "message",
            createdAt: "2026-12-03T00:00:01.000Z",
            message: {
              id: "bench-turn-assistant",
              role: "assistant",
              text: state.text,
              reasoningText: state.thinking,
              streaming: state.working,
              createdAt: "2026-12-03T00:00:01.000Z",
            },
          },
        ]
      : []),
  ];

  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: "bench-thread",
    activeThreadKey: "bench-thread",
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: entries as never,
    timelineAnchorMessageId: null,
    setTimelineAnchor: () => {},
  });

  return React.createElement(
    "div",
    { id: "bench-timeline", style: { height: "100%", minHeight: 0, display: "flex", flexDirection: "column" } },
    React.createElement(MessagesTimeline, {
      isWorking: state.working,
      listRef,
      timelineEntries: entries as never,
      latestRun: null,
      turnDiffSummaries: [],
      routeThreadKey: "bench-thread",
      onOpenThread: () => {},
      supportsConversationRollback: false,
      onRevertToTurnCount: () => {},
      isRevertingCheckpoint: false,
      onImageExpand: () => {},
      activeThreadEnvironmentId: "local" as never,
      markdownCwd: undefined,
      resolvedTheme: "dark",
      timestampFormat: "relative" as never,
      workspaceRoot: "/workspace",
      runs: [],
      anchorMessageId: null,
      onAnchorReady: () => {},
      onAnchorSizeChanged: () => {},
      contentInsetEndAdjustment: 0,
      onIsAtEndChange: follow.onIsAtEndChangeStable,
      liveFollowEnabled: follow.timelineLiveFollowEnabled,
      onViewportAttach: follow.attachTimelineViewport,
      onFooterGrow: follow.onTimelineFooterGrowStable,
      emptyPlaceholderInset: 0,
    }),
  );
}

createRoot(document.getElementById("app")!).render(
  React.createElement(I18nProvider, null, React.createElement(BenchApp)),
);

(window as unknown as Record<string, unknown>).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], _toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: "#bench-timeline",
      chunks,
      toolOutput: _toolOutput,
      sentinel,
      onStart: () => {
        setStateExtern?.(() => ({ text: "", thinking: "", working: true }));
      },
      onChunk: (chunk) => {
        if (chunk.type === "text_delta") {
          setStateExtern?.((prev) => ({ ...prev, text: prev.text + chunk.delta }));
        } else if (chunk.type === "thinking_delta") {
          setStateExtern?.((prev) => ({ ...prev, thinking: prev.thinking + chunk.delta }));
        } else if (chunk.type === "tool_call_start") {
          setStateExtern?.((prev) => ({ ...prev, tool: { id: chunk.id, name: chunk.name, status: "inProgress", detail: "" } }));
        } else if (chunk.type === "tool_call_delta") {
          setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, detail: (prev.tool.detail ?? "") + chunk.delta } } : prev);
        } else if (chunk.type === "tool_call_end") {
          setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, detail: chunk.arguments } } : prev);
        }
      },
      onToolResult: (_chunk, toolOutput) => {
        setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, status: "completed", detail: toolOutput } } : prev);
      },
      onFinish: () => {
        setStateExtern?.((prev) => ({ ...prev, working: false }));
      },
    });
  },
};
`;

const ZCODE_ENTRY_SOURCE = `
import "./src/styles.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationTimeline } from "./src/v4/ConversationTimeline.tsx";
import { ZCodeIntlProvider } from "./src/i18n/IntlProvider.tsx";
import { TooltipProvider } from "./src/components/ui/tooltip.tsx";
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

let setStateExtern: ((updater: (prev: { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; inputText: string; status: "inputStreaming" | "running" | "success"; outputText?: string } }) => { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; inputText: string; status: "inputStreaming" | "running" | "success"; outputText?: string } }) => void) | undefined;

function BenchApp() {
  const [state, setState] = useState<{ text: string; thinking: string; working: boolean; tool?: { id: string; name: string; inputText: string; status: "inputStreaming" | "running" | "success"; outputText?: string } }>({ text: "", thinking: "", working: false });
  setStateExtern = setState;

  const rows = [
    {
      rowId: 1,
      turnId: "bench-turn-1",
      createdAt: 1700000000000,
      createdAtSeq: 1,
      kind: "userInput",
      origin: "realUser",
      text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.",
    },
    ...(state.thinking
      ? [
          {
            rowId: 2,
            turnId: "bench-turn-1",
            createdAt: 1700000000001,
            createdAtSeq: 2,
            kind: "reasoning",
            state: state.working && !state.tool && !state.text ? "streaming" : "complete",
            text: state.thinking,
          },
        ]
      : []),
    ...(state.tool
      ? [
          {
            rowId: 3,
            turnId: "bench-turn-1",
            createdAt: 1700000000002,
            createdAtSeq: 3,
            kind: "toolCall",
            toolCallId: state.tool.id,
            toolName: state.tool.name,
            inputText: state.tool.inputText,
            status: state.tool.status,
            ...(state.tool.outputText !== undefined ? { output: { text: state.tool.outputText } } : {}),
          },
        ]
      : []),
    ...(state.text
      ? [
          {
            rowId: 4,
            turnId: "bench-turn-1",
            createdAt: 1700000000003,
            createdAtSeq: 4,
            kind: "assistantText",
            state: state.working ? "streaming" : "complete",
            text: state.text,
          },
        ]
      : []),
  ];

  return React.createElement(
    "div",
    { id: "bench-timeline", style: { height: "100%" } },
    React.createElement(ConversationTimeline, {
      rows: rows as never,
      totalCount: rows.length,
      sessionKey: "bench-session",
      rowContext: {
        theme: "dark",
        workspacePath: "/workspace",
      } as never,
    }),
  );
}

createRoot(document.getElementById("app")!).render(
  React.createElement(
    ZCodeIntlProvider,
    { initialLocale: "zh-CN" },
    React.createElement(TooltipProvider, null, React.createElement(BenchApp)),
  ),
);

(window as unknown as Record<string, unknown>).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: "#bench-timeline",
      chunks,
      toolOutput,
      sentinel,
      onStart: () => setStateExtern?.(() => ({ text: "", thinking: "", working: true })),
      onChunk: (chunk) => {
        if (chunk.type === "text_delta") {
          setStateExtern?.((prev) => ({ ...prev, text: prev.text + chunk.delta }));
        } else if (chunk.type === "thinking_delta") {
          setStateExtern?.((prev) => ({ ...prev, thinking: prev.thinking + chunk.delta }));
        } else if (chunk.type === "tool_call_start") {
          setStateExtern?.((prev) => ({ ...prev, tool: { id: chunk.id, name: chunk.name, inputText: "", status: "inputStreaming" } }));
        } else if (chunk.type === "tool_call_delta") {
          setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, inputText: prev.tool.inputText + chunk.delta } } : prev);
        } else if (chunk.type === "tool_call_end") {
          setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, inputText: chunk.arguments, status: "running" } } : prev);
        }
      },
      onToolResult: (_chunk, toolOutput) => {
        setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, status: "success", outputText: toolOutput } } : prev);
      },
      onFinish: () => setStateExtern?.((prev) => ({ ...prev, working: false })),
    });
  },
};
`;

const OPENCODE_ENTRY_SOURCE = `
import "@opencode/ui/styles/tailwind";
import "./src/styles/index.css";
import "@opencode/ui/styles/tokens";
import { render } from "solid-js/web";
import { createStore } from "solid-js/store";
import { SessionTimeline } from "./src/timeline/session-timeline.tsx";
import { CurrentSessionProviders } from "./src/lab/current-session-lab.tsx";
import { DialogProvider } from "@opencode/ui/context/dialog";
import { createAutoScroll } from "@opencode/ui/hooks";
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

const [doc, setDoc] = createStore({
  sessionID: "bench-session",
  status: { type: "busy" as const },
  diffs: [],
  messages: [
    {
      id: "msg-user",
      type: "user" as const,
      text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.",
      time: { created: 1_735_689_600_000 },
      metadata: { agent: "build", model: { id: "claude-sonnet-4", providerID: "anthropic" } },
    },
    {
      id: "msg-assistant",
      type: "assistant" as const,
      agent: "build",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
      content: [
        { type: "reasoning" as const, text: "" },
        { type: "text" as const, text: "" },
      ] as Array<Record<string, unknown>>,
      time: { created: 1_735_689_601_000 },
    },
  ],
});

function BenchTimeline() {
  const scroll = createAutoScroll({ working: () => doc.status.type !== "idle" });
  return (
    <DialogProvider>
      <CurrentSessionProviders document={doc as never} directory="/workspace">
        <main style={{ height: "100%", "min-height": "0" }}>
        <div id="bench-timeline" ref={scroll.scrollRef} onScroll={scroll.handleScroll} onPointerDown={scroll.handleInteraction}
          style={{ height: "100%", overflow: "auto" }}>
          <div ref={scroll.contentRef}><SessionTimeline document={doc as never} /></div>
        </div>
        </main>
      </CurrentSessionProviders>
    </DialogProvider>
  );
}
render(() => <BenchTimeline />, document.getElementById("app")!);

(window as unknown as Record<string, unknown>).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: "#bench-timeline",
      chunks,
      toolOutput,
      sentinel,
      onStart: () => {
        setDoc("status", { type: "busy" } as never);
        setDoc("messages", 1, "content", [
          { type: "reasoning", text: "" },
          { type: "text", text: "" },
        ] as never);
      },
      onChunk: (chunk) => {
        if (chunk.type === "text_delta") {
          const idx = doc.messages[1].content.length - 1;
          setDoc("messages", 1, "content", idx, "text", (t: string) => t + chunk.delta);
        } else if (chunk.type === "thinking_delta") {
          setDoc("messages", 1, "content", 0, "text", (t: string) => t + chunk.delta);
        } else if (chunk.type === "tool_call_start") {
          const textPart = doc.messages[1].content.at(-1);
          setDoc("messages", 1, "content", [
            doc.messages[1].content[0]!,
            {
              type: "tool",
              id: chunk.id,
              name: chunk.name,
              state: { status: "running", input: {} },
              time: { created: Date.now(), ran: Date.now() },
            },
            textPart!,
          ] as never);
        } else if (chunk.type === "tool_call_end") {
          let parsed: Record<string, unknown> = {};
          try { parsed = JSON.parse(chunk.arguments); } catch {}
          setDoc("messages", 1, "content", 1, "state", "input", parsed as never);
        }
      },
      onToolResult: (_chunk, toolOutput) => {
        setDoc("messages", 1, "content", 1, "state", {
          status: "completed",
          input: (doc.messages[1].content[1] as { state: { input: Record<string, unknown> } }).state.input,
          content: [{ type: "text", text: toolOutput }],
        } as never);
      },
      onFinish: () => {
        setDoc("messages", 1, "time", "completed", Date.now());
        setDoc("status", { type: "idle" } as never);
      },
    });
  },
};
`;

const KIMI_CODE_ENTRY_SOURCE = `
import "@moonshot-ai/app-ui/style.css";
import { createApp, h, ref } from "vue";
import { createKimiI18n } from "@moonshot-ai/app-i18n";
import type { ChatTurn, ToolCall } from "@moonshot-ai/app-core/client/types";
import { useTranscriptScroll } from "@moonshot-ai/app-client/composables";
import ChatPane from "./src/chat/ChatPane.vue";
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

const turns = ref<ChatTurn[]>([]);
const working = ref(false);
const activeTool = ref<ToolCall | undefined>(undefined);

const app = createApp({
  setup() {
    const scroll = useTranscriptScroll({ sessionId: () => "bench-session" });
    return () =>
      h(
        "div",
        {
          id: "bench-timeline",
          ref: (el: unknown) => scroll.bindScroller(el as HTMLElement | null),
          class: "panes",
          style: "height: 100%; min-height: 0; overflow: auto",
          onScroll: scroll.onScroll,
          onWheel: scroll.onInput,
          onPointerdown: scroll.onInput,
          onTouchstart: scroll.onInput,
          onTouchmove: scroll.onInput,
        },
        [
          h(ChatPane as never, {
            turns: turns.value,
            windowHistory: true,
            isFollowing: scroll.following.value,
            sessionId: "bench-session",
            cwd: "/workspace",
            turnActive: working.value,
            working: working.value,
            historyState: new Map(),
          }),
        ],
      );
  },
});
app.use(createKimiI18n({ locale: "en" }));
app.mount("#app");

(window as unknown as Record<string, unknown>).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: "#bench-timeline",
      chunks,
      toolOutput,
      sentinel,
      onStart: () => {
        working.value = true;
        activeTool.value = undefined;
        turns.value = [
          {
            id: "bench-user",
            role: "user",
            no: 1,
            text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.",
          } as unknown as ChatTurn,
          {
            id: "bench-assistant",
            role: "assistant",
            no: 1,
            thinking: "",
            text: "",
            blocks: [],
          } as unknown as ChatTurn,
        ];
      },
      onChunk: (chunk) => {
        const assistant = turns.value[1] as ChatTurn & { thinking?: string; text: string; blocks?: Array<Record<string, unknown>> };
        if (!assistant) return;
        const blocks = [...(assistant.blocks ?? [])];
        if (chunk.type === "thinking_delta") {
          const prev = blocks.at(-1);
          if (prev?.kind === "thinking") {
            blocks[blocks.length - 1] = { ...prev, thinking: String(prev.thinking ?? "") + chunk.delta, streaming: true };
          } else {
            blocks.push({ kind: "thinking", thinking: chunk.delta, streaming: true });
          }
          turns.value = [turns.value[0]!, { ...assistant, thinking: (assistant.thinking ?? "") + chunk.delta, blocks } as ChatTurn];
        } else if (chunk.type === "tool_call_start") {
          const prev = blocks.at(-1);
          if (prev?.kind === "thinking") blocks[blocks.length - 1] = { ...prev, streaming: false };
          const tool: ToolCall = { id: chunk.id, name: chunk.name, arg: "", status: "running" };
          activeTool.value = tool;
          blocks.push({ kind: "tool", tool, streaming: true });
          turns.value = [turns.value[0]!, { ...assistant, blocks } as ChatTurn];
        } else if (chunk.type === "tool_call_delta" && activeTool.value) {
          const tool: ToolCall = { ...activeTool.value, arg: activeTool.value.arg + chunk.delta };
          activeTool.value = tool;
          const idx = blocks.findIndex((b) => b.kind === "tool");
          if (idx >= 0) blocks[idx] = { kind: "tool", tool, streaming: true };
          turns.value = [turns.value[0]!, { ...assistant, blocks } as ChatTurn];
        } else if (chunk.type === "tool_call_end" && activeTool.value) {
          const tool: ToolCall = { ...activeTool.value, arg: chunk.arguments };
          activeTool.value = tool;
          const idx = blocks.findIndex((b) => b.kind === "tool");
          if (idx >= 0) blocks[idx] = { kind: "tool", tool, streaming: true };
          turns.value = [turns.value[0]!, { ...assistant, blocks } as ChatTurn];
        } else if (chunk.type === "text_delta") {
          const prev = blocks.at(-1);
          if (prev?.kind === "text") {
            blocks[blocks.length - 1] = { ...prev, text: String(prev.text ?? "") + chunk.delta, streaming: true };
          } else {
            blocks.push({ kind: "text", text: chunk.delta, streaming: true });
          }
          turns.value = [turns.value[0]!, { ...assistant, text: assistant.text + chunk.delta, blocks } as ChatTurn];
        }
      },
      onToolResult: (_chunk, toolOutput) => {
        const assistant = turns.value[1] as ChatTurn & { blocks?: Array<Record<string, unknown>> };
        if (!assistant || !activeTool.value) return;
        const tool: ToolCall = { ...activeTool.value, status: "ok", resultText: toolOutput };
        activeTool.value = tool;
        const blocks = [...(assistant.blocks ?? [])];
        const idx = blocks.findIndex((b) => b.kind === "tool");
        if (idx >= 0) blocks[idx] = { kind: "tool", tool, streaming: false };
        turns.value = [turns.value[0]!, { ...assistant, blocks } as ChatTurn];
      },
      onFinish: () => {
        working.value = false;
        const assistant = turns.value[1] as ChatTurn & { blocks?: Array<Record<string, unknown>> };
        if (!assistant) return;
        const blocks = (assistant.blocks ?? []).map((b) => ({ ...b, streaming: false }));
        turns.value = [turns.value[0]!, { ...assistant, blocks } as ChatTurn];
      },
    });
  },
};
`;

const PI_ENTRY_SOURCE = `
import "./src/web/elanor.css";
import "./src/web/style.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Messages, rowEstimates, transcriptRows } from "./src/web/Chat.tsx";
import { useChatScroll } from "./src/web/use-chat-scroll.ts";
import { ToolActivityContext } from "./src/web/chat-context.ts";
import { codingToolActivities } from "./plugins/coding-tools/activity.tsx";

const tools = new Map(Object.entries(codingToolActivities));
import { measureStreamRender, type BenchStreamChunk } from "/__bench_measure__.ts";

let setStateExtern: ((updater: (prev: { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; args: Record<string, unknown>; status: "running" | "done"; output: string } }) => { text: string; thinking: string; working: boolean; tool?: { id: string; name: string; args: Record<string, unknown>; status: "running" | "done"; output: string } }) => void) | undefined;

function BenchApp() {
  const [state, setState] = useState<{ text: string; thinking: string; working: boolean; tool?: { id: string; name: string; args: Record<string, unknown>; status: "running" | "done"; output: string } }>({ text: "", thinking: "", working: false });
  setStateExtern = setState;

  const content = [
    ...(state.thinking ? [{ type: "thinking", thinking: state.thinking }] : []),
    ...(state.tool ? [{ type: "toolCall", id: state.tool.id, name: state.tool.name, arguments: state.tool.args }] : []),
    ...(state.text ? [{ type: "text", text: state.text }] : []),
  ];
  const transcript = {
    working: state.working,
    busy: state.working,
    earlier: false,
    compactions: [],
    queued: [],
    items: [
      { type: "user", key: "user-1", text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test.", files: [], images: [] },
      ...(content.length ? [{
        type: "assistant", key: "assistant-1", streaming: state.working,
        message: { role: "assistant", content, timestamp: 1735689601000, stopReason: "stop" },
        tools: state.tool ? [{ ...state.tool, images: [] }] : [],
      }] : []),
    ],
  };
  const rows = transcriptRows(transcript.items as never, tools, state.working);
  const follow = useChatScroll({ rows, estimates: rowEstimates });
  return React.createElement(
    ToolActivityContext.Provider,
    { value: tools },
    React.createElement("div", { className: "app", style: { height: "100%", minHeight: 0 } },
      React.createElement("main", { className: "main" },
        React.createElement("div", { id: "bench-timeline", className: "scroller transcript", ref: follow.scroller },
          React.createElement(Messages, { transcript: transcript as never, rows, list: follow.list, range: follow.range }),
        ),
      ),
      React.createElement("div", { id: "side-dock", className: "side-dock" }),
    ),
  );
}

createRoot(document.getElementById("app")!).render(React.createElement(BenchApp));

(window as unknown as Record<string, unknown>).__benchStream = {
  ready: true,
  runStream(chunks: readonly BenchStreamChunk[], toolOutput: string, sentinel: string) {
    return measureStreamRender({
      containerSelector: "#bench-timeline",
      chunks,
      toolOutput,
      sentinel,
      onStart: () => setStateExtern?.(() => ({ text: "", thinking: "", working: true })),
      onChunk: (chunk) => {
        if (chunk.type === "text_delta") {
          setStateExtern?.((prev) => ({ ...prev, text: prev.text + chunk.delta }));
        } else if (chunk.type === "thinking_delta") {
          setStateExtern?.((prev) => ({ ...prev, thinking: prev.thinking + chunk.delta }));
        } else if (chunk.type === "tool_call_start") {
          setStateExtern?.((prev) => ({
            ...prev,
            tool: { id: chunk.id, name: chunk.name, args: {}, status: "running", output: "" },
          }));
        } else if (chunk.type === "tool_call_end") {
          let parsed: Record<string, unknown> = {};
          try { parsed = JSON.parse(chunk.arguments); } catch {}
          setStateExtern?.((prev) => prev.tool ? { ...prev, tool: { ...prev.tool, args: parsed } } : prev);
        }
      },
      onToolResult: (_chunk, toolOutput) => {
        setStateExtern?.((prev) =>
          prev.tool ? { ...prev, tool: { ...prev.tool, status: "done", output: toolOutput } } : prev,
        );
      },
      onFinish: () => setStateExtern?.((prev) => ({ ...prev, working: false })),
    });
  },
};
`;

async function kimiPlugins(appRoot: string): Promise<readonly Plugin[]> {
  const req = createRequire(join(appRoot, "package.json"));
  const presetRoot = join(appRoot, "../vite-preset");
  const presetRequire = createRequire(join(presetRoot, "package.json"));
  const [{ default: vue }, { default: Icons }, { FileSystemIconLoader }] = await Promise.all([
    import(pathToFileURL(presetRequire.resolve("@vitejs/plugin-vue")).href),
    import(pathToFileURL(presetRequire.resolve("unplugin-icons/vite")).href),
    import(pathToFileURL(presetRequire.resolve("unplugin-icons/loaders")).href),
  ]);
  const compiler = req("vue/compiler-sfc");
  compiler.registerTS(() => req("typescript-legacy"));
  const icons = Icons({
    compiler: "vue3",
    collectionsNodeResolvePath: appRoot,
    customCollections: { kimi: FileSystemIconLoader(join(appRoot, "../app-ui/src/icons/kimi")) },
  });
  return [
    vue({ compiler }),
    {
      name: "harness:kimi-native-raw-icons",
      enforce: "pre",
      resolveId(id) {
        if (id.startsWith("~icons/") && id.endsWith("?raw")) return `\0bench-raw-icon:${id}`;
      },
      load(id) {
        if (id.startsWith("\0bench-raw-icon:")) return icons.load.call(this, id.slice("\0bench-raw-icon:".length));
      },
    },
    icons,
  ];
}

async function tailwindPlugins(appRoot: string): Promise<readonly Plugin[]> {
  const sourceRoot = realpathSync(appRoot);
  const req = createRequire(join(appRoot, "package.json"));
  const mod = await import(pathToFileURL(req.resolve("@tailwindcss/vite")).href);
  return [
    {
      name: "harness:native-tailwind-sources",
      enforce: "pre",
      transform(code, id) {
        if (id !== join(sourceRoot, "src/index.css")) return;
        // The temporary HTML build root must not replace the app's native class scan root.
        return code.replace('@import "tailwindcss";', `@import "tailwindcss" source(${JSON.stringify(sourceRoot)});`);
      },
    },
    ...mod.default(),
  ];
}

const DESCRIPTORS: readonly WebAdapterDescriptor[] = [
  {
    id: "t3code",
    vitePlugins: tailwindPlugins,
    name: "t3code (MessagesTimeline)",
    runtime: "Chromium + production component replay (React 19)",
    submodulePath: "references/t3code",
    appSubdir: "apps/web",
    viteResolve: () => ({ tsconfigPaths: true }),
    entryExt: ".tsx",
    prepareCommand: ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--child-concurrency=1"]],
    entrySource: T3CODE_ENTRY_SOURCE,
    smoothingOff: () => ({ note: "关闭平滑显示，原生减少动态效果关闭 Markdown 淡入与动画跟随" }),
  },
  {
    id: "zcode",
    vitePlugins: tailwindPlugins,
    name: "zcode (ConversationTimeline)",
    runtime: "Chromium + production component replay (React 19)",
    submodulePath: "references/zcode",
    appSubdir: "packages/ui",
    viteResolve: (appRoot) => ({
      tsconfigPaths: true,
      alias: { "@": join(appRoot, "src") },
      extensionAlias: { ".js": [".ts", ".tsx", ".js"] },
    }),
    entryExt: ".tsx",
    prepareCommand: ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--child-concurrency=1"]],
    entrySource: ZCODE_ENTRY_SOURCE,
    smoothingOff: (repoRoot) => ({
      note: "关闭平滑显示，停用逐词淡入插件",
      edits: [{
        path: join(repoRoot, "packages/ui/src/components/ai-elements/message.tsx"),
        from: /    const revealStateRef = useRef\(createStreamingRevealState\(\)\);[\s\S]*?    const messageRemarkPlugins =/,
        to: "    const messageRehypePluginsWithReveal = messageRehypePlugins;\n    const messageRemarkPlugins =",
      }],
    }),
  },
  {
    id: "opencode",
    name: "opencode (@opencode/session-ui)",
    runtime: "Chromium + production component replay (SolidJS)",
    submodulePath: "references/opencode",
    appSubdir: "packages/session-ui",
    vitePlugins: async (appRoot) => {
      const req = createRequire(join(appRoot, "package.json"));
      const mod = await import(pathToFileURL(req.resolve("vite-plugin-solid")).href);
      const solid = mod.default ?? mod;
      const appRequire = createRequire(join(appRoot, "../app/package.json"));
      const tailwind = await import(pathToFileURL(appRequire.resolve("@tailwindcss/vite")).href);
      return [solid(), ...tailwind.default()];
    },
    viteResolve: () => ({ tsconfigPaths: true }),
    entryExt: ".tsx",
    prepareCommand: ["bun", ["install"]],
    entrySource: OPENCODE_ENTRY_SOURCE,
    smoothingOff: () => ({ note: "关闭平滑显示，原生减少动态效果关闭单词淡入与工具状态动画" }),
  },
  {
    id: "kimi-code",
    name: "kimi-code (ChatPane / TranscriptList)",
    runtime: "Chromium + production component replay (Vue 3)",
    submodulePath: "references/kimi-code",
    appSubdir: "packages/app-components",
    vitePlugins: kimiPlugins,
    viteResolve: () => ({ tsconfigPaths: true }),
    entryExt: ".ts",
    prepareCommand: ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--child-concurrency=1"]],
    entrySource: KIMI_CODE_ENTRY_SOURCE,
    smoothingOff: (repoRoot) => ({
      note: "关闭平滑显示，停用 Markdown 逐字显示和淡入",
      edits: [{
        path: join(repoRoot, "packages/app-markdown/src/Markdown.vue"),
        from: ':smooth-streaming="streaming"',
        to: ':smooth-streaming="false" :typewriter="false" :fade="false"',
      }],
    }),
  },
  {
    id: "pi",
    name: "pi (apps/p2 Messages)",
    runtime: "Chromium + production component replay (React 19)",
    submodulePath: "references/pi",
    appSubdir: "apps/p2",
    viteResolve: () => ({ tsconfigPaths: true }),
    entryExt: ".tsx",
    prepareCommand: ["npm", ["install", "--ignore-scripts"]],
    entrySource: PI_ENTRY_SOURCE,
    smoothingOff: (repoRoot) => ({
      note: "关闭平滑显示，停用行位移动画及思考切换淡出等待",
      edits: [{
        path: join(repoRoot, "apps/p2/src/web/activity/ThoughtSlot.tsx"),
        from: "const FADE_OUT = 160;",
        to: "const FADE_OUT = 0;",
      }],
    }),
  },
];

function defineWebAdapter(spec: WebAdapterDescriptor): CompareAdapterSpec {
  return {
    id: spec.id,
    name: spec.name,
    runtime: spec.runtime,
    storage: "none (component replay)",
    note: "Worker peak RSS includes build tooling and excludes Chromium.",
    submodulePath: spec.submodulePath,
    isPrepared({ root }) {
      return existsSync(join(root, spec.submodulePath, "node_modules"));
    },
    prepare({ root, exec }) {
      const dir = join(root, spec.submodulePath);
      const [cmd, args] = spec.prepareCommand;
      exec(cmd, args, { cwd: dir, timeoutMs: 600_000 });
    },
    async run({ root, samplesOverride }) {
      const repoRoot = join(root, spec.submodulePath);
      if (!existsSync(join(repoRoot, "node_modules"))) {
        throw new Error(`Missing node_modules in ${repoRoot} (run with --prepare)`);
      }
      const appRoot = join(repoRoot, spec.appSubdir);
      const viteConfigFile = spec.viteConfigSubpath
        ? join(repoRoot, spec.viteConfigSubpath)
        : undefined;
      return runWebStreamBench(
        {
          id: spec.id,
          appRoot,
          fsAllowRoots: [repoRoot, root],
          viteConfigFile,
          vitePlugins: await spec.vitePlugins?.(appRoot),
          viteResolve: spec.viteResolve?.(appRoot, repoRoot),
          entryExt: spec.entryExt,
          entrySource: spec.entrySource,
          readySelector: spec.readySelector,
          smoothingOff: spec.smoothingOff(repoRoot),
        },
        { samplesOverride },
      );
    },
  };
}

export const WEB_STREAM_ADAPTERS: readonly CompareAdapterSpec[] =
  DESCRIPTORS.map(defineWebAdapter);
