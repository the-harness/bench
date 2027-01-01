import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const kimiCodeAdapter: CompareAdapterSpec = {
  id: "kimi-code",
  name: "kimi-code",
  runtime: `Node ${process.version} (tsx)`,
  storage: "JSONL (wire.jsonl + state.json + minidb)",
  submodulePath: "references/kimi-code",
  isPrepared({ root }) {
    return existsSync(join(root, "references", "kimi-code", "node_modules", ".bin", "tsx"));
  },
  prepare({ root, exec }) {
    const dir = join(root, "references", "kimi-code");
    exec("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: dir,
      timeoutMs: 600_000,
    });
    exec("pnpm", ["run", "build:packages"], { cwd: dir, timeoutMs: 600_000 });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const kimiRoot = join(root, "references", "kimi-code");
    const tsxBin = join(kimiRoot, "node_modules", ".bin", "tsx");
    if (!existsSync(tsxBin)) {
      throw new Error(`Missing tsx binary in ${kimiRoot} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", "kimi-code.worker.mjs");
    const rawLoader = join(kimiRoot, "build", "register-raw-text-loader.mjs");
    return runWorkerAdapter(
      {
        command: tsxBin,
        prefixArgs: ["--import", rawLoader, worker],
        cwd: kimiRoot,
        env: { ...env, BENCH_SCENARIO: scenario, KIMI_ROOT: kimiRoot },
      },
      workDir,
      samplesOverride,
    );
  },
};
