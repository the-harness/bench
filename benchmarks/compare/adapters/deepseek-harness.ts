import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const deepseekHarnessAdapter: CompareAdapterSpec = {
  id: "deepseek-harness",
  name: "deepseek-harness",
  runtime: `Node ${process.version} (built lib)`,
  storage: "JSONL + zstd",
  submodulePath: "references/deepseek-harness",
  isPrepared({ root }) {
    return existsSync(
      join(
        root,
        "references",
        "deepseek-harness",
        "packages",
        "session",
        "session-persistence-jsonl",
        "lib",
        "index.js",
      ),
    );
  },
  prepare({ root, exec }) {
    const dir = join(root, "references", "deepseek-harness");
    exec("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: dir,
      timeoutMs: 600_000,
    });
    exec("pnpm", ["run", "build:native-system"], { cwd: dir, timeoutMs: 300_000 });
    exec("pnpm", ["exec", "tsx", "scripts/compile-referenced-projects.ts", "host-libraries"], {
      cwd: dir,
      timeoutMs: 600_000,
    });
    exec(
      process.execPath,
      ["--max-old-space-size=8192", "./node_modules/typescript/bin/tsc", "-p", "tsconfig.host.json"],
      { cwd: dir, timeoutMs: 600_000 },
    );
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const dshRoot = join(root, "references", "deepseek-harness");
    const persistenceEntry = join(
      dshRoot,
      "packages",
      "session",
      "session-persistence-jsonl",
      "lib",
      "index.js",
    );
    if (!existsSync(persistenceEntry)) {
      throw new Error(`Missing built artifact: ${persistenceEntry} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", "deepseek-harness.worker.mjs");
    return runWorkerAdapter(
      {
        command: scenario === "history-page" ? join(dshRoot, "node_modules", ".bin", "tsx") : process.execPath,
        prefixArgs: [worker],
        cwd: dshRoot,
        env: { ...env, BENCH_SCENARIO: scenario, DSH_ROOT: dshRoot },
      },
      workDir,
      samplesOverride,
    );
  },
};
