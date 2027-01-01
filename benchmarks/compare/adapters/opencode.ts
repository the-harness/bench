import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

function resolveBun(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync("which", ["bun"], { env, encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export const opencodeAdapter: CompareAdapterSpec = {
  id: "opencode",
  name: "opencode",
  runtime: "Bun (bun:sqlite + Drizzle + Effect)",
  storage: "SQLite (bun:sqlite)",
  submodulePath: "references/opencode",
  isPrepared({ root }) {
    return existsSync(join(root, "references", "opencode", "node_modules"));
  },
  prepare({ root, env, exec }) {
    if (!resolveBun(env)) throw new Error("bun binary not found in PATH");
    const dir = join(root, "references", "opencode");
    exec("bun", ["install"], { cwd: dir, timeoutMs: 600_000 });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const bunBin = resolveBun(env);
    if (!bunBin) throw new Error("bun binary not found in PATH");
    const opencodeRoot = join(root, "references", "opencode");
    if (!existsSync(join(opencodeRoot, "node_modules"))) {
      throw new Error(`Missing node_modules in ${opencodeRoot} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", scenario === "agent-step" || scenario === "multi-session" ? "opencode.native.worker.mjs" : "opencode.worker.mjs");
    return runWorkerAdapter(
      {
        command: bunBin,
        prefixArgs: ["run", worker],
        cwd: opencodeRoot,
        env: { ...env, OPENCODE_ROOT: opencodeRoot, BENCH_SCENARIO: env.BENCH_SCENARIO ?? scenario },
      },
      workDir,
      samplesOverride,
    );
  },
};
