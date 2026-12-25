import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const zcodeAdapter: CompareAdapterSpec = {
  id: "zcode",
  name: "zcode",
  note: "历史翻页使用默认 v4 冷投影及原生 60-row tail/rowsRange，含全量持久消息重建，不含 gateway/IPC/UI；多会话使用原生 Read/Write/Bash；yolo 为基准无人值守运行显式授予权限。",
  runtime: `Node ${process.version} (built dist)`,
  storage: "SQLite (node:sqlite)",
  submodulePath: "references/zcode",
  isPrepared({ root }) {
    return existsSync(
      join(
        root,
        "references",
        "zcode",
        "apps",
        "zcode-cli",
        "packages",
        "adapters",
        "dist",
        "storage",
        "index.js",
      ),
    );
  },
  prepare({ root, exec }) {
    const dir = join(root, "references", "zcode");
    exec("pnpm", ["install", "--frozen-lockfile", "--child-concurrency=1"], { cwd: dir, timeoutMs: 600_000 });
    exec("pnpm", ["run", "build:sea:prepare"], { cwd: dir, timeoutMs: 600_000 });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const zcodeRoot = join(root, "references", "zcode");
    const adaptersEntry = join(
      zcodeRoot,
      "apps",
      "zcode-cli",
      "packages",
      "adapters",
      "dist",
      "storage",
      "index.js",
    );
    if (!existsSync(adaptersEntry)) {
      throw new Error(`Missing built artifact: ${adaptersEntry} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", "zcode.worker.mjs");
    const tsxBin = join(zcodeRoot, "node_modules", ".bin", "tsx");
    return runWorkerAdapter(
      {
        command: existsSync(tsxBin) ? tsxBin : process.execPath,
        prefixArgs: [worker],
        cwd: zcodeRoot,
        env: { ...env, BENCH_SCENARIO: scenario, ZCODE_ROOT: zcodeRoot },
        timeoutMs: scenario === "multi-session" ? 900_000 : undefined,
      },
      workDir,
      samplesOverride,
    );
  },
};
