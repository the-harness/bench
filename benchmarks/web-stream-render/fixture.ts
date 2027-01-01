import {
  measureStreamRender,
  type BenchStreamChunk,
  type StreamRenderResult,
} from "/__bench_measure__.ts";
import { ChatDurationField, ChatTimestampField } from "@harness/chat-transcript/types";
import { ReadTool } from "@harness/pi-tools/ui";
import {
  ChatToolCallSlot,
  ChatTranscript,
  type ToolCallItem,
  UiChatTranscriptService,
} from "@harness/chat-transcript/ui";
import { MarkdownCodeBlock, MarkdownHighlighterService } from "@harness/ui-markdown";
import { Scope } from "@harness/di";
import {
  AssistantMessage,
  type LlmChunk,
  type Message,
  mergeStreamChunk,
  MessageMeta,
  TextBlock,
  TextDeltaChunk,
  TextEndChunk,
  TextStartChunk,
  ThinkingBlock,
  ThinkingDeltaChunk,
  ThinkingEndChunk,
  ThinkingStartChunk,
  ToolCallBlock,
  ToolCallDeltaChunk,
  ToolCallEndChunk,
  ToolCallStartChunk,
  ToolResultMessage,
  UserMessage,
} from "@harness/llm";
import { provideScope } from "@harness/ui-di";
import { UiNotificationService } from "@harness/ui-notifications";
import { RpcClientService } from "@harness/rpc";
import { TransportClient, type TransportCallOptions, type TransportPayload } from "@harness/transport";
import { UiStorageService } from "@harness/ui-storage";
import { UiThemeService } from "@harness/ui-theme";
import { computed, createApp, defineComponent, h, shallowRef } from "vue";
import "virtual:uno.css";
import "./src/style.css";

class FixtureTransportClient extends TransportClient {
  override async call(route: string, _options?: TransportCallOptions): Promise<TransportPayload | void> {
    throw new Error(`Unexpected fixture RPC: ${route}`);
  }

  override async *stream(route: string, _options?: TransportCallOptions): AsyncIterable<string> {
    throw new Error(`Unexpected fixture stream: ${route}`);
  }
}

const scope = Scope.createRoot();
scope.provideAll([
  [TransportClient, FixtureTransportClient],
  RpcClientService,
  UiStorageService,
  UiThemeService,
  UiNotificationService,
  MarkdownHighlighterService,
]);
scope.setup(() => {
  ChatToolCallSlot.use(defineComponent({
    props: ["tool"],
    setup(props: { readonly tool: ToolCallItem }, { slots }) {
      return () => props.tool.name === "read"
        ? h(ReadTool, { tool: props.tool, codeBlock: MarkdownCodeBlock })
        : slots.default?.();
    },
  }));
});
await scope.ready();

const messages = shallowRef<readonly Message[]>([]);
let user: UserMessage;
let committed: Message[] = [];
let draft: AssistantMessage | undefined;

const transcript = {
  messages: computed(() => messages.value),
  hasMoreMessages: () => false,
  loadHistory: async () => {},
  loadOlder: async () => 0,
  loadTurnOutline: async () => [],
} as unknown as UiChatTranscriptService;

const viewScope = Object.assign(Object.create(scope), {
  get: (id: unknown) => (id === UiChatTranscriptService ? transcript : scope.get(id as never)),
  getOptional: (id: unknown) => (id === UiChatTranscriptService ? transcript : scope.getOptional(id as never)),
}) as Scope;

function refresh(): void {
  messages.value = [user, ...committed, ...(draft ? [draft] : [])];
}

let nextIndex = 0;
let openText: { readonly kind: "text" | "thinking"; readonly index: number; text: string } | undefined;
const toolIndexes = new Map<string, number>();

function emit(chunk: LlmChunk): void {
  const base = draft ?? AssistantMessage.create({ content: [], provider: "bench", model: "bench" });
  draft = mergeStreamChunk(base, chunk);
  refresh();
}

function closeText(): void {
  if (!openText) return;
  const { kind, index, text } = openText;
  openText = undefined;
  emit(
    kind === "text"
      ? TextEndChunk.create({ index, block: TextBlock.create({ text }) })
      : ThinkingEndChunk.create({ index, block: ThinkingBlock.create({ thinking: text }) }),
  );
}

function applyBenchChunk(chunk: BenchStreamChunk): void {
  if (chunk.type === "text_delta" || chunk.type === "thinking_delta") {
    const kind = chunk.type === "text_delta" ? "text" : "thinking";
    if (openText?.kind !== kind) {
      closeText();
      openText = { kind, index: nextIndex++, text: "" };
      emit(kind === "text" ? TextStartChunk.create({ index: openText.index }) : ThinkingStartChunk.create({ index: openText.index }));
    }
    openText.text += chunk.delta;
    const { index } = openText;
    emit(kind === "text" ? TextDeltaChunk.create({ index, delta: chunk.delta }) : ThinkingDeltaChunk.create({ index, delta: chunk.delta }));
    return;
  }
  if (chunk.type === "tool_call_start") {
    closeText();
    const index = nextIndex++;
    toolIndexes.set(chunk.id, index);
    emit(ToolCallStartChunk.create({ index, id: chunk.id, name: chunk.name }));
    return;
  }
  const index = toolIndexes.get(chunk.id);
  if (index === undefined) return;
  emit(
    chunk.type === "tool_call_delta"
      ? ToolCallDeltaChunk.create({ index, delta: chunk.delta })
      : ToolCallEndChunk.create({
          index,
          block: ToolCallBlock.create({ id: chunk.id, name: chunk.name, arguments: chunk.arguments }),
        }),
  );
}

createApp({
  setup() {
    provideScope(viewScope);
    return () => h("div", {
      id: "bench-timeline",
      style: { height: "100%", minHeight: "0", display: "flex", flexDirection: "column" },
    }, [h(ChatTranscript, { sessionId: "bench-session" as any })]);
  },
}).mount("#app");

async function runStream(
  chunks: readonly BenchStreamChunk[],
  toolOutput: string,
  sentinel: string,
): Promise<StreamRenderResult> {
  return measureStreamRender({
    containerSelector: '[role="region"][aria-label="Messages"]',
    chunks,
    toolOutput,
    sentinel,
    onStart: () => {
      user = UserMessage.create({
        id: "bench-user",
        content: [TextBlock.create({ text: "Fix duplicate rows on the next page. Keep the old cursor working, and show me the test." })],
        meta: new MessageMeta().set(ChatTimestampField, Date.now()),
      });
      committed = [];
      draft = undefined;
      nextIndex = 0;
      openText = undefined;
      toolIndexes.clear();
      refresh();
    },
    onChunk: (chunk) => {
      applyBenchChunk(chunk);
      refresh();
    },
    onToolResult: (chunk, output) => {
      const result = ToolResultMessage.create({
        toolCallId: chunk.id,
        toolName: chunk.name,
        content: [TextBlock.create({ text: output })],
      });
      committed.push(result);
      refresh();
    },
    onFinish: (elapsedMs) => {
      if (draft) {
        committed.push(
          AssistantMessage.create({
            id: draft.id,
            provider: "bench",
            model: "bench",
            content: draft.content,
            meta: new MessageMeta().set(ChatDurationField, elapsedMs),
          }),
        );
        draft = undefined;
      }
      refresh();
    },
  });
}

export type { StreamRenderResult };

declare global {
  interface Window {
    __benchStream?: {
      readonly ready: boolean;
      runStream: typeof runStream;
    };
  }
}

window.__benchStream = { ready: true, runStream };
