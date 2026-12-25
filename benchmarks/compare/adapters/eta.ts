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

export const etaAdapter: CompareAdapterSpec = {
  id: "eta",
  name: "eta",
  note: "多会话通过原生 esmrun 执行文件读取、写入与 shell 验证。",
  runtime: "Bun",
  storage: scenario => scenario === "history-page" ? "SQLite (Eta Timeline)" : "JSONL (Eta journal)",
  submodulePath: "references/eta",
  isPrepared({ root }) {
    return existsSync(join(root, "references", "eta", "node_modules"));
  },
  prepare({ root, env, exec }) {
    if (!resolveBun(env)) throw new Error("bun binary not found in PATH");
    const dir = join(root, "references", "eta");
    exec("bun", ["install"], { cwd: dir, timeoutMs: 600_000 });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const bunBin = resolveBun(env);
    if (!bunBin) throw new Error("bun binary not found in PATH");
    const etaRoot = join(root, "references", "eta");
    if (!existsSync(join(etaRoot, "node_modules"))) {
      throw new Error(`Missing node_modules in ${etaRoot} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters",
      scenario === "history-page" ? "eta.history.worker.mjs" : "eta.worker.mjs");
    return runWorkerAdapter(
      {
        command: bunBin,
        prefixArgs: ["run", worker],
        cwd: etaRoot,
        env: { ...env, ETA_ROOT: etaRoot, BENCH_SCENARIO: env.BENCH_SCENARIO ?? scenario },
      },
      workDir,
      samplesOverride,
    );
  },
};
