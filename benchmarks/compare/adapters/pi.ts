import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const piAdapter: CompareAdapterSpec = {
  id: "pi",
  name: "pi",
  runtime: `Node ${process.version} (built dist)`,
  storage: "JSONL (tree-linked entries)",
  submodulePath: "references/pi",
  isPrepared({ root }) {
    return existsSync(
      join(
        root,
        "references",
        "pi",
        "packages",
        "coding-agent",
        "dist",
        "core",
        "session-manager.js",
      ),
    );
  },
  prepare({ root, exec }) {
    const dir = join(root, "references", "pi");
    exec("npm", ["install", "--ignore-scripts"], { cwd: dir, timeoutMs: 600_000 });
    exec("npm", ["run", "hydrate:model-data"], { cwd: dir, timeoutMs: 600_000 });
    exec("npm", ["run", "build:offline"], { cwd: dir, timeoutMs: 600_000 });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const entry = join(
      root,
      "references",
      "pi",
      "packages",
      "coding-agent",
      "dist",
      "core",
      "session-manager.js",
    );
    if (!existsSync(entry)) {
      throw new Error(`Missing built artifact: ${entry} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", "pi.worker.mjs");
    return runWorkerAdapter(
      {
        command: process.execPath,
        prefixArgs: [worker],
        cwd: root,
        env: { ...env, BENCH_SCENARIO: scenario, PI_ENTRY: entry },
      },
      workDir,
      samplesOverride,
    );
  },
};
