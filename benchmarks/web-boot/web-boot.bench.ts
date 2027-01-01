import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { defineBench, main, type BenchMetrics } from "../support/bench.ts";

const benchDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(benchDir, "../..");
const webRoot = join(repoRoot, "apps/web");
const BENCH_TOKEN = "web-boot-bench-token";

interface DevServerHandle {
  readonly url: string;
  close(): Promise<void>;
}

async function startDevServer(): Promise<DevServerHandle> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", "vite-plus/register", "scripts/dev.ts", "--host", "127.0.0.1", "--port", "0"],
    {
      cwd: webRoot,
      env: {
        ...process.env,
        HARNESS_DATA_DIR: ":memory:",
        HARNESS_TOKEN: BENCH_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for web dev server to listen.\n${output}`));
    }, 30_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/Harness listening on (http:\/\/\S+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Web dev server exited early with code ${String(code)}.\n${output}`));
    });
  });

  return {
    url,
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    },
  };
}

let browserPromise: Promise<Browser> | undefined;
let warmServerPromise: Promise<DevServerHandle> | undefined;

function getBrowser(): Promise<Browser> {
  return (browserPromise ??= chromium.launch({ headless: true }));
}

function getWarmServer(): Promise<DevServerHandle> {
  return (warmServerPromise ??= startDevServer());
}

async function closeHarness(): Promise<void> {
  const tasks: Promise<void>[] = [];
  if (browserPromise) {
    tasks.push(
      browserPromise.then((browser) => browser.close()).finally(() => {
        browserPromise = undefined;
      }),
    );
  }
  if (warmServerPromise) {
    tasks.push(
      warmServerPromise.then((server) => server.close()).finally(() => {
        warmServerPromise = undefined;
      }),
    );
  }
  await Promise.all(tasks);
}

async function measureBoot(url: string): Promise<BenchMetrics> {
  const browser = await getBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  let requests = 0;
  page.on("request", () => {
    requests += 1;
  });

  try {
    const start = performance.now();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const domContentLoadedMs = performance.now() - start;

    await page.waitForFunction(
      () => !document.querySelector(".harness-boot-loading"),
      undefined,
      { timeout: 60_000 },
    );
    const mountMs = performance.now() - start;

    await page.locator(".app-shell").waitFor({ state: "visible", timeout: 60_000 });
    const workbenchReadyMs = performance.now() - start;

    return {
      durationMs: workbenchReadyMs,
      domContentLoadedMs,
      mountMs,
      workbenchReadyMs,
      requests,
    };
  } finally {
    await context.close();
  }
}

const definition = defineBench({
  seed: () => {},
  cases: [
    {
      id: "dev-cold-boot",
      measures: "冷启动 web dev server 并打开全新浏览器标签页，直至主工作区 .app-shell 可见",
      samples: 3,
      isolate: true,
      async run() {
        const server = await startDevServer();
        try {
          return await measureBoot(server.url);
        } finally {
          await server.close();
        }
      },
    },
    {
      id: "dev-warm-boot",
      measures: "复用已预热的 web dev server 打开全新浏览器上下文，直至主工作区 .app-shell 可见",
      samples: 5,
      async run() {
        const server = await getWarmServer();
        return await measureBoot(server.url);
      },
    },
  ],
});

void main(import.meta.url, definition, closeHarness);
