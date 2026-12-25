import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { build, preview, type Plugin, type PreviewServer, type UserConfig } from "vite-plus";
import { CODE_REPLY, PROSE_REPLY, type WebStreamWorkload } from "../../web-stream-render/workload.ts";
import { summarizeMetrics } from "../../support/bench.ts";
import type { CompareCaseMeasurement } from "../types.ts";
import type { StreamRenderResult } from "./measure.ts";

const webDir = dirname(fileURLToPath(import.meta.url));
const measurePath = join(webDir, "measure.ts");

type Smoothing = "default" | "off";

export interface WebSmoothingEdit {
  readonly path: string;
  readonly from: string | RegExp;
  readonly to: string;
}

export interface WebSmoothingOff {
  readonly note: string;
  readonly edits?: readonly WebSmoothingEdit[];
}

export interface WebStreamBenchConfig {
  readonly id: string;
  readonly appRoot: string;
  readonly fsAllowRoots: readonly string[];
  readonly viteConfigFile?: string;
  readonly vitePlugins?: readonly Plugin[];
  readonly viteResolve?: UserConfig["resolve"];
  readonly entryExt?: ".ts" | ".tsx";
  readonly entrySource: string;
  readonly readySelector?: string;
  readonly defaultSamples?: number;
  readonly smoothingOff?: WebSmoothingOff;
}

interface ActiveWebHarness {
  readonly url: string;
  readonly browser: Browser;
  readonly smoothing: Smoothing;
  close(): Promise<void>;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function benchVirtualPlugin(config: WebStreamBenchConfig): Plugin {
  const ext = config.entryExt ?? ".tsx";
  const entryVirtualRequest = `/__bench_entry__${ext}`;
  const entryVirtualId = join(config.appRoot, `__bench_entry__${ext}`);
  const measureVirtualId = join(config.appRoot, "__bench_measure__.ts");

  return {
    name: `harness:web-stream-bench-${config.id}`,
    resolveId(id) {
      if (id === entryVirtualRequest) return entryVirtualId;
      if (id === "/__bench_measure__.ts") return measureVirtualId;
      return undefined;
    },
    load(id) {
      if (id === entryVirtualId) return config.entrySource;
      if (id === measureVirtualId) return readFileSync(measurePath, "utf8");
      return undefined;
    },
  };
}

function disableNativeSmoothing(edits: readonly WebSmoothingEdit[]): Plugin {
  const targets = edits.map((edit) => ({ ...edit, resolved: realpathSync(edit.path) }));
  const pending = new Set(targets);
  return {
    name: "bench:disable-native-smoothing",
    enforce: "pre",
    transform(source, id) {
      let code = source;
      for (const edit of targets) {
        if (id !== edit.resolved && id !== edit.path) continue;
        if (code.split(edit.from).length !== 2) {
          this.error(`Expected exactly one smoothing setting in ${edit.path}`);
        }
        code = code.replace(edit.from, edit.to);
        pending.delete(edit);
      }
      return code === source ? undefined : { code, map: null };
    },
    buildEnd(error) {
      if (error || !pending.size) return;
      this.error(`Smoothing settings were not loaded: ${[...pending].map((edit) => edit.path).join(", ")}`);
    },
  };
}

const IMMEDIATE_DISPLAY_CSS = `<style>
#app, #app *, #app *::before, #app *::after {
  animation: none !important;
  transition: none !important;
  scroll-behavior: auto !important;
}
</style>`;

export async function startWebHarness(
  config: WebStreamBenchConfig,
  smoothing: Smoothing = "default",
): Promise<ActiveWebHarness> {
  if (smoothing === "off" && !config.smoothingOff) throw new Error(`No smoothing-off setup for ${config.id}`);
  const artifactsRoot = join(webDir, "../../../temp/artifacts");
  await mkdir(artifactsRoot, { recursive: true });
  const buildRoot = await mkdtemp(join(artifactsRoot, `web-bench-${config.id}-`));
  const base = `/bench-${randomUUID()}/`;
  const input = join(buildRoot, "index.html");
  const outDir = join(buildRoot, "dist");
  let server: PreviewServer | undefined;
  let browser: Browser | undefined;
  const close = async () => {
    await browser?.close();
    if (server) await new Promise<void>((resolve, reject) => {
      server!.httpServer.close((error) => error ? reject(error) : resolve());
    });
    await rm(buildRoot, { recursive: true, force: true });
  };
  try {
    const ext = config.entryExt ?? ".tsx";
    const reduceMotion = smoothing === "off";
    const nativeEdits = reduceMotion ? config.smoothingOff?.edits ?? [] : [];
    await writeFile(input, `<!doctype html><html lang="en" class="dark" data-theme="dark" data-color-scheme="dark"${reduceMotion ? ' data-motion="reduce"' : ""}><head><meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Web Stream Render Bench</title>${reduceMotion ? IMMEDIATE_DISPLAY_CSS : ""}</head><body style="margin:0">
      <div id="app" style="position:relative;width:min(760px,100%);height:min(620px,100dvh);margin:auto"></div>
      <script type="module" src="/__bench_entry__${ext}"></script></body></html>`);
    await build({
      base,
      root: buildRoot,
      configFile: config.viteConfigFile ?? false,
      plugins: [benchVirtualPlugin(config), ...(nativeEdits.length ? [disableNativeSmoothing(nativeEdits)] : []), ...(config.vitePlugins ?? [])],
      assetsInclude: ["**/*.riv"],
      ...(config.viteResolve ? { resolve: config.viteResolve } : {}),
      build: { outDir, emptyOutDir: true, rollupOptions: { input } },
      logLevel: "silent",
    });
    server = await preview({
      base,
      root: config.appRoot,
      configFile: false,
      build: { outDir },
      preview: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    const address = server.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind preview server");
    browser = await chromium.launch({ headless: true });
    return { url: `http://127.0.0.1:${address.port}${base}`, browser, smoothing, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function runSingleSample(
  harness: ActiveWebHarness,
  readySelector?: string,
  workload: WebStreamWorkload = CODE_REPLY,
): Promise<StreamRenderResult> {
  const context = await harness.browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "dark",
    reducedMotion: harness.smoothing === "off" ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      pageErrors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on("requestfailed", (req) => {
    pageErrors.push(`requestfailed ${req.url()}: ${req.failure()?.errorText ?? "unknown"}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) {
      pageErrors.push(`HTTP ${String(res.status())} ${res.url()}`);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await page.goto(harness.url, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __benchStream?: { ready?: boolean } }).__benchStream?.ready),
      undefined,
      { timeout: 30_000 },
    );
    if (readySelector) {
      await page.locator(readySelector).first().waitFor({ state: "visible", timeout: 30_000 });
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (harness.smoothing === "off") {
      await page.locator("#app").evaluate((app) => {
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.motion !== "reduce") {
          throw new Error("The smoothing-off page did not start in reduced motion");
        }
        for (const event of ["animationstart", "transitionrun"]) {
          app.addEventListener(event, () => { app.dataset.benchMotion = event; }, { capture: true });
        }
      });
    }
    const evalPromise = page.evaluate(
      ({ chunks, toolOutput, sentinel }) => {
        const api = (
          window as unknown as {
            __benchStream: {
              runStream: (
                c: typeof chunks,
                t: string,
                s: string,
              ) => Promise<StreamRenderResult>;
            };
          }
        ).__benchStream;
        return api.runStream(chunks, toolOutput, sentinel);
      },
      workload,
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const suffix = pageErrors.length > 0 ? `; pageerrors: ${pageErrors.join(" | ")}` : "";
        reject(new Error(`Timed out after 35000ms running web stream sample${suffix}`));
      }, 35_000);
    });
    const result = await Promise.race([evalPromise, timeoutPromise]);
    if (harness.smoothing === "off") {
      const motion = await page.locator("#app").evaluate((app) => app.dataset.benchMotion
        ?? app.getAnimations({ subtree: true }).find((animation) => animation.playState === "running")?.constructor.name);
      if (motion) throw new Error(`The smoothing-off replay still animated: ${motion}`);
    }
    return result;
  } catch (error) {
    if (pageErrors.length > 0 && error instanceof Error && !error.message.includes("pageerrors:")) {
      error.message = `${error.message}; pageerrors: ${pageErrors.join(" | ")}`;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    await context.close();
  }
}

async function runSampleWithReloadRetry(
  harness: ActiveWebHarness,
  readySelector?: string,
  workload: WebStreamWorkload = CODE_REPLY,
): Promise<StreamRenderResult> {
  try {
    return await runSingleSample(harness, readySelector, workload);
  } catch (error) {
    if (error instanceof Error && error.message.includes("Execution context was destroyed")) {
      return await runSingleSample(harness, readySelector, workload);
    }
    throw error;
  }
}

export async function runWebStreamBench(
  config: WebStreamBenchConfig,
  options: { readonly samplesOverride?: number } = {},
): Promise<readonly CompareCaseMeasurement[]> {
  const smoothingOff = config.smoothingOff;
  if (!smoothingOff) throw new Error(`No smoothing-off setup for ${config.id}`);
  const samples = Math.max(1, options.samplesOverride ?? config.defaultSamples ?? 8);
  const harness = await startWebHarness(config);
  try {
    const immediate = await startWebHarness(config, "off");
    try {
      const profiles = [
        { browser: harness, scale: "stream-reply-text", workload: PROSE_REPLY, measures: "简短正文 · 默认显示", results: [] as StreamRenderResult[] },
        { browser: harness, scale: "stream-reply-visible", workload: CODE_REPLY, measures: "带工具和代码的回复 · 默认显示", results: [] as StreamRenderResult[] },
        { browser: immediate, scale: "stream-reply-visible-unsmoothed", workload: CODE_REPLY, measures: smoothingOff.note, results: [] as StreamRenderResult[] },
      ] as const;
      const runProfile = ({ browser, workload }: typeof profiles[number]) => runSampleWithReloadRetry(browser, config.readySelector, workload);
      for (const profile of profiles) await runProfile(profile);
      for (let i = 0; i < samples; i++) {
        const order = i % 2 === 0 ? profiles : [...profiles].reverse();
        for (const profile of order) {
          profile.results.push(await runProfile(profile));
        }
      }
      const peakRssMb = (process.resourceUsage().maxRSS * 1024) / 1024 / 1024;
      return profiles.map(({ scale, measures, results }) => {
        const durations = results.map((result) => result.durationMs);
        const metricSamples = results.map((result) => ({ ...result }));
        return {
          scale,
          id: scale,
          measures,
          samples,
          samplesMs: durations,
          medianMs: median(durations),
          minMs: Math.min(...durations),
          maxMs: Math.max(...durations),
          peakRssMb,
          metrics: summarizeMetrics(metricSamples),
          metricSamples,
        };
      });
    } finally {
      await immediate.close();
    }
  } finally {
    await harness.close();
  }
}
