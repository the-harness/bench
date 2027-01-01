import { existsSync } from "node:fs";
import { join } from "node:path";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

export const ohMyPiAdapter: CompareAdapterSpec = {
  id: "oh-my-pi",
  name: "Oh My Pi",
  runtime: "Bun (native TypeScript sources)",
  storage: "JSONL (tree-linked entries)",
  submodulePath: "references/oh-my-pi",
  isPrepared({ root }) {
    const dir = join(root, "references", "oh-my-pi");
    return existsSync(join(dir, "node_modules")) &&
      existsSync(join(dir, "packages", "natives", "native", `pi_natives.${process.platform}-${process.arch}.node`)) &&
      existsSync(join(dir, "packages", "coding-agent", "src", "export", "html", "viewer.generated.json"));
  },
  prepare({ root, exec, env }) {
    const dir = join(root, "references", "oh-my-pi");
    exec("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: dir, timeoutMs: 600_000 });
    exec("bun", ["run", "gen:export-viewer"], { cwd: dir, timeoutMs: 600_000 });
    exec("bun", ["run", "build:native"], {
      cwd: dir,
      timeoutMs: 1_800_000,
      env: { OMP_NATIVE_CARGO_PROFILE: "ci", CARGO_BUILD_JOBS: env.CARGO_BUILD_JOBS ?? "16" },
    });
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const entry = join(root, "references", "oh-my-pi", "packages", "coding-agent", "src", "session", "session-manager.ts");
    if (!existsSync(entry)) throw new Error(`Missing Oh My Pi reference: ${entry}`);
    return runWorkerAdapter({
      command: "bun",
      prefixArgs: [join(root, "benchmarks", "compare", "adapters", "oh-my-pi.worker.mjs")],
      cwd: root,
      env: { ...env, BENCH_SCENARIO: scenario, OMP_ENTRY: entry },
    }, workDir, samplesOverride);
  },
};
