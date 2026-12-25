import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSingleSample, startWebHarness, type WebStreamBenchConfig } from "../compare/web/runner.ts";
import { defineBench, main } from "../support/bench.ts";

const benchDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(benchDir, "../..");
const webRoot = join(repoRoot, "apps/web");
const fixturePath = join(benchDir, "fixture.ts");

type WebBenchHarness = Awaited<ReturnType<typeof startWebHarness>>;
let harnessPromise: Promise<WebBenchHarness> | undefined;

export function harnessWebConfig(): WebStreamBenchConfig {
  return {
    id: "harness",
    appRoot: webRoot,
    fsAllowRoots: [repoRoot],
    viteConfigFile: join(webRoot, "vite.config.ts"),
    entryExt: ".ts",
    entrySource: readFileSync(fixturePath, "utf8"),
    readySelector: '[role="region"][aria-label="Messages"]',
    smoothingOff: {
      note: "关闭平滑显示，停用 Markdown 逐字显示和淡入",
    },
  };
}

function getWebHarness(): Promise<WebBenchHarness> {
  return (harnessPromise ??= startWebHarness(harnessWebConfig()));
}

async function closeWebHarness(): Promise<void> {
  if (!harnessPromise) return;
  const harness = await harnessPromise;
  harnessPromise = undefined;
  await harness.close();
}

const definition = defineBench({
  seed: () => {},
  cases: [
    {
      id: "stream-reply-visible",
      measures: "生产构建的聊天面板回放定时模型事件，直至回复正文在视口内可读",
      samples: 8,
      async run() {
        return { ...await runSingleSample(await getWebHarness(), harnessWebConfig().readySelector) };
      },
    },
  ],
});

void main(import.meta.url, definition, closeWebHarness);
