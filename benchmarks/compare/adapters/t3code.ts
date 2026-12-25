import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const t3codeAdapter: CompareAdapterSpec = {
  id: "t3code",
  name: "t3code",
  runtime: `Node ${process.version} (strip-types)`,
  storage: "SQLite (history reads); native Codex state (provider agent workloads)",
  note: "agent-step / multi-session use T3 CodexAdapterV2 with the native Codex app-server and workspace-write tools; uses provider-side user/assistant history injection. RSS is the Node worker; T3 Orchestrator's SQLite projection and the provider subprocess RSS are outside this measurement.",
  submodulePath: "references/t3code",
  isPrepared({ root }) {
    return existsSync(join(root, "references", "t3code", "node_modules"));
  },
  prepare({ root, exec }) {
    const dir = join(root, "references", "t3code");
    exec("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: dir,
      timeoutMs: 600_000,
    });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const t3Root = join(root, "references", "t3code");
    if (!existsSync(join(t3Root, "node_modules"))) {
      throw new Error(`Missing node_modules in ${t3Root} (run with --prepare)`);
    }
    const worker = join(root, "benchmarks", "compare", "adapters", scenario === "agent-step" || scenario === "multi-session" ? "t3code.agent.worker.ts" : "t3code.worker.ts");
    return runWorkerAdapter(
      {
        command: process.execPath,
        timeoutMs: scenario === "multi-session" ? 2_400_000 : 1_800_000,
        prefixArgs: [worker],
        cwd: join(t3Root, "apps", "server"),
        env: { ...env, T3CODE_ROOT: t3Root, BENCH_SCENARIO: env.BENCH_SCENARIO ?? scenario },
      },
      workDir,
      samplesOverride,
    );
  },
};
