import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

function preparationIdentity(root: string) {
  const helper = join(root, "benchmarks", "compare", "adapters", "minimax-code.prepare.mjs");
  return {
    referenceCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: join(root, "references", "minimax-code"), encoding: "utf8",
    }).trim(),
    helperSha256: createHash("sha256").update(readFileSync(helper)).digest("hex"),
    nodeVersion: process.version,
    nodeAbi: process.versions.modules,
  };
}

function isPrepared(root: string): boolean {
  const dist = join(root, "references", "minimax-code", "dist");
  if (!existsSync(join(dist, "benchmark-native.mjs")) || !existsSync(join(dist, "quickjs-worker.js"))) return false;
  try {
    const stamp = JSON.parse(readFileSync(join(dist, "benchmark-native.prepared.json"), "utf8"));
    return JSON.stringify(stamp) === JSON.stringify(preparationIdentity(root));
  } catch {
    return false;
  }
}

export const minimaxCodeAdapter: CompareAdapterSpec = {
  id: "minimax-code",
  name: "MiniMax Code",
  runtime: `Node ${process.version} (native embedded TUI runtime)`,
  storage: "SQLite display projection + canonical JSONL",
  submodulePath: "references/minimax-code",
  isPrepared({ root }) { return isPrepared(root); },
  prepare({ root, exec }) {
    const cwd = join(root, "references", "minimax-code");
    exec("npm", [
      "exec", "--yes", "--package=node-gyp@12.4.0", "--package=pnpm@9.12.0", "--",
      "pnpm", "install", "--frozen-lockfile",
    ], { cwd, timeoutMs: 600_000 });
    exec(process.execPath, ["scripts/build.mjs"], { cwd, timeoutMs: 600_000 });
    exec(process.execPath, [join(root, "benchmarks", "compare", "adapters", "minimax-code.prepare.mjs"), cwd], {
      cwd: root,
      timeoutMs: 600_000,
    });
    writeFileSync(join(cwd, "dist", "benchmark-native.prepared.json"), JSON.stringify(preparationIdentity(root)));
  },
  run({ root, workDir, scenario, samplesOverride, env }) {
    if (!isPrepared(root)) throw new Error("MiniMax Code native preparation is missing or stale; rerun with --prepare");
    return runWorkerAdapter({
      command: process.execPath,
      prefixArgs: [join(root, "benchmarks", "compare", "adapters", "minimax-code.worker.mjs")],
      cwd: root,
      env: {
        ...env,
        BENCH_SCENARIO: scenario,
        MINIMAX_CODE_ENTRY: join(root, "references", "minimax-code", "dist", "benchmark-native.mjs"),
      },
    }, workDir, samplesOverride);
  },
};
