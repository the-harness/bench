export interface BenchTextDeltaChunk {
  readonly type: "text_delta";
  readonly delta: string;
  readonly checkpoint?: string;
  readonly firstWords?: string;
  readonly watch?: string;
  readonly delayAfterMs?: number;
}

export interface BenchThinkingDeltaChunk {
  readonly type: "thinking_delta";
  readonly delta: string;
}

export interface BenchToolCallStartChunk {
  readonly type: "tool_call_start";
  readonly id: string;
  readonly name: string;
}

export interface BenchToolCallDeltaChunk {
  readonly type: "tool_call_delta";
  readonly id: string;
  readonly delta: string;
}

export interface BenchToolCallEndChunk {
  readonly type: "tool_call_end";
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export type BenchStreamChunk =
  | BenchTextDeltaChunk
  | BenchThinkingDeltaChunk
  | BenchToolCallStartChunk
  | BenchToolCallDeltaChunk
  | BenchToolCallEndChunk;

export interface StreamRenderResult {
  readonly durationMs: number;
  readonly firstVisibleMs: number;
  readonly firstReadableMs: number;
  readonly watchPauseMs: number;
  readonly watchProgressCount: number;
  readonly tailReadableMs: number;
  readonly slowestUpdateMs: number;
  readonly tailLatencyMs: number;
  readonly longTasks: number;
  readonly maxFrameGapMs: number;
  readonly overBudgetFrames: number;
  readonly maxDeliveryDelayMs: number;
}

export interface StreamMeasureHooks {
  readonly containerSelector: string;
  readonly chunks: readonly BenchStreamChunk[];
  readonly toolOutput: string;
  readonly sentinel: string;
  readonly onStart: () => void | Promise<void>;
  readonly onChunk: (chunk: BenchStreamChunk) => void;
  readonly onToolResult?: (chunk: BenchToolCallEndChunk, toolOutput: string) => void;
  readonly onFinish: (elapsedMs: number) => void;
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

async function waitUntil(at: number): Promise<void> {
  while (performance.now() < at) {
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(at - performance.now())));
  }
}

function hasReadableOpacity(element: HTMLElement, container: HTMLElement): boolean {
  let opacity = 1;
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    opacity *= Number(getComputedStyle(parent).opacity);
    if (opacity < 0.5) return false;
    if (parent === container) break;
  }
  return true;
}

function isReadable(container: HTMLElement, textContent: string, text: string): boolean {
  let match = textContent.indexOf(text);
  if (match < 0) return false;

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let offset = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const length = node.textContent?.length ?? 0;
    const parent = node.parentElement;
    while (match >= 0 && match + text.length <= offset + length) {
      if (parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        // Streaming renderers can reveal a phrase via multiple inline text nodes.
        // Its final glyph marks when the complete phrase has arrived at the reading position.
        const end = match + text.length - offset;
        const range = document.createRange();
        range.setStart(node, end - 1);
        range.setEnd(node, end);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const element = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (
            element && container.contains(element) && (parent.contains(element) || element.contains(parent)) &&
            hasReadableOpacity(parent, container)
          ) return true;
        }
      }
      match = textContent.indexOf(text, match + text.length);
    }
    if (match < 0) break;
    offset += length;
  }
  return false;
}

function readOpenShadowText(root: HTMLElement | ShadowRoot): string {
  let text = "";
  for (const element of root.querySelectorAll("*")) {
    const shadow = element.shadowRoot;
    if (shadow) text += (shadow.textContent ?? "") + readOpenShadowText(shadow);
  }
  return text;
}

interface Checkpoint {
  readonly text: string;
  readonly due: number;
  readonly deliveredAt: number;
  visibleAt?: number;
}

export async function measureStreamRender(hooks: StreamMeasureHooks): Promise<StreamRenderResult> {
  await hooks.onStart();
  const container = document.querySelector(hooks.containerSelector);
  if (!(container instanceof HTMLElement)) throw new Error(`Missing transcript ${hooks.containerSelector}`);
  await nextFrame();
  await nextFrame();
  const frameBudget = 25;

  const longTasks: PerformanceEntry[] = [];
  const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries()));
  observer.observe({ type: "longtask" });

  const checkpoints: Checkpoint[] = [];
  const watches: Checkpoint[] = [];
  const sourceText = hooks.chunks
    .filter((chunk) => chunk.type === "text_delta")
    .map((chunk) => chunk.delta)
    .join("")
    .replace(/[\s\u200B]/g, "");
  const pendingCode = new Map(
    ["WHERE created_at < :time", "boundaryRow.id"]
      .map((line) => [line, line.replace(/\s/g, "")] as const)
      .filter(([, expected]) => sourceText.includes(expected)),
  );
  let watchProgressCount = 0;
  const observeCode = (content: string) => {
    if (pendingCode.size === 0) return;
    const normalized = content.replace(/[\s\u200B]/g, "");
    for (const [line, expected] of pendingCode) {
      if (normalized.includes(expected)) pendingCode.delete(line);
    }
  };
  let maxFrameGapMs = 0;
  let overBudgetFrames = 0;
  let lastFrame: number | undefined;
  let frame = 0;
  let startTime = Infinity;
  const observe = (now: number) => {
    if (lastFrame !== undefined) {
      const gap = now - lastFrame;
      maxFrameGapMs = Math.max(gap, maxFrameGapMs);
      if (gap > frameBudget) overBudgetFrames++;
    }
    if (now >= startTime) lastFrame = now;
    const content = container.textContent ?? "";
    for (const checkpoint of checkpoints) {
      if (checkpoint.visibleAt === undefined && isReadable(container, content, checkpoint.text)) {
        checkpoint.visibleAt = performance.now();
      }
    }
    for (let index = watches.length - 1; index >= 0; index--) {
      const watch = watches[index]!;
      if (watch.visibleAt !== undefined) break;
      if (!isReadable(container, content, watch.text)) continue;
      const visibleAt = performance.now();
      watchProgressCount++;
      for (let earlier = 0; earlier <= index; earlier++) {
        watches[earlier]!.visibleAt ??= visibleAt;
      }
      break;
    }
    observeCode(content);
    frame = requestAnimationFrame(observe);
  };
  frame = requestAnimationFrame(observe);

  try {
    startTime = performance.now() + 55;
    let due = startTime;
    let maxDeliveryDelayMs = 0;
    let lastTextDue = 0;
    let lastTextDeliveredAt = 0;
    for (const [index, chunk] of hooks.chunks.entries()) {
      await waitUntil(due);
      maxDeliveryDelayMs = Math.max(maxDeliveryDelayMs, performance.now() - due);
      if (chunk.type === "text_delta") {
        const deliveredAt = performance.now();
        if (chunk.firstWords) checkpoints.push({ text: chunk.firstWords, due, deliveredAt });
        if (chunk.checkpoint) checkpoints.push({ text: chunk.checkpoint, due, deliveredAt });
        if (chunk.watch) watches.push({ text: chunk.watch, due, deliveredAt });
        lastTextDue = due;
        lastTextDeliveredAt = deliveredAt;
      }
      hooks.onChunk(chunk);
      if (chunk.type === "tool_call_end") {
        due += 170;
        await waitUntil(due);
        hooks.onToolResult?.(chunk, hooks.toolOutput);
      }
      // Model events arrive in varying bursts, on an absolute clock independent of renderer speed.
      due += chunk.type === "text_delta" ? (chunk.delayAfterMs ?? [42, 62, 34, 53][index % 4]!) : 70;
    }

    await waitUntil(due);
    hooks.onFinish(Math.round(lastTextDue - startTime));
    if (checkpoints.length < 2 || checkpoints.at(-1)?.text !== hooks.sentinel) {
      throw new Error("The workload must mark the first and final text");
    }
    const deadline = performance.now() + 5_000;
    await nextFrame();
    while (
      [...checkpoints, ...watches].some((item) => item.visibleAt === undefined) ||
      !isReadable(container, container.textContent ?? "", hooks.sentinel)
    ) {
      if (performance.now() >= deadline) {
        const missing = [...checkpoints, ...watches].filter((item) => item.visibleAt === undefined).map((item) => item.text);
        if (missing.length > 0) throw new Error(`Reply was outside the viewport or missing: ${missing.join(", ")}`);
        throw new Error("Final reply moved outside the viewport after completion");
      }
      await nextFrame();
    }
    const finished = performance.now();
    cancelAnimationFrame(frame);
    while (pendingCode.size > 0) {
      observeCode((container.textContent ?? "") + readOpenShadowText(container));
      if (pendingCode.size === 0) break;
      if (performance.now() >= deadline) {
        throw new Error(`Missing rendered code: ${[...pendingCode.keys()].join(", ")}`);
      }
      await nextFrame();
    }
    const entries = [...longTasks, ...observer.takeRecords()];
    const delays = checkpoints.map((item) => item.visibleAt! - item.due);
    const first = checkpoints[0]!;
    const last = checkpoints.at(-1)!;
    const watchEvents = watches
      .flatMap((item) => [
        { at: item.deliveredAt, progress: false },
        { at: item.visibleAt!, progress: true },
      ])
      .sort((a, b) => a.at - b.at || Number(a.progress) - Number(b.progress));
    let pending = 0;
    let pauseStart = first.visibleAt!;
    let watchPauseMs = 0;
    for (const event of watchEvents) {
      const at = Math.min(event.at, lastTextDeliveredAt);
      if (pending > 0 && at > first.visibleAt!) {
        watchPauseMs = Math.max(watchPauseMs, at - pauseStart);
      }
      if (event.at > lastTextDeliveredAt) break;
      if (event.progress) {
        pending--;
        pauseStart = Math.max(event.at, first.visibleAt!);
      } else {
        if (pending === 0) pauseStart = Math.max(event.at, first.visibleAt!);
        pending++;
      }
    }
    if (pending > 0) {
      watchPauseMs = Math.max(watchPauseMs, lastTextDeliveredAt - pauseStart);
    }
    return {
      firstReadableMs: first.visibleAt! - first.deliveredAt,
      tailReadableMs: last.visibleAt! - lastTextDeliveredAt,
      watchPauseMs,
      watchProgressCount,
      durationMs: checkpoints.at(-1)!.visibleAt! - startTime,
      firstVisibleMs: delays[0]!,
      slowestUpdateMs: Math.max(...delays),
      tailLatencyMs: delays.at(-1)!,
      longTasks: entries.filter((entry) => entry.startTime >= startTime && entry.startTime < finished).length,
      maxFrameGapMs,
      overBudgetFrames,
      maxDeliveryDelayMs,
    };
  } finally {
    cancelAnimationFrame(frame);
    observer.disconnect();
  }
}
