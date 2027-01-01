import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBenchPayload } from "../../benchmarks/compare/support/adapter.ts";
import type { CompareReport } from "../../benchmarks/compare/types.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("T3's workspace sandbox returns native file contents to the model", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "t3-native-tool-e2e-"));
  try {
    const output = join(dir, "report.json");
    const result = spawnSync(process.execPath, [
      "benchmarks/compare/run.ts", "--scenario", "agent-step", "--impl", "t3code",
      "--samples", "1", "--json", output,
    ], { cwd: root, encoding: "utf8", timeout: 180_000 });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(output, "utf8")) as CompareReport;
    const [t3] = report.results;
    assert.equal(t3?.status, "ok", t3?.error);
    assert.deepEqual(t3.cases.map((item) => item.scale), ["step-12-turn", "step-120-turn"]);
    assert.ok(t3.cases.every(({ metrics }) => metrics?.toolTransitions === 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T3 removes the native workspace after every concurrent sample", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "t3-native-cleanup-e2e-"));
  const t3Root = join(root, "references", "t3code");
  try {
    const result = spawnSync(process.execPath, [
      join(root, "benchmarks", "compare", "adapters", "t3code.agent.worker.ts"),
      "--path", dir, "--case", "concurrent-5-sessions", "--samples", "2",
    ], {
      cwd: join(t3Root, "apps", "server"),
      env: { ...process.env, BENCH_SCENARIO: "multi-session", T3CODE_ROOT: t3Root },
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const measurement = parseBenchPayload(result.stdout);
    assert.equal(measurement.samples, 2);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
