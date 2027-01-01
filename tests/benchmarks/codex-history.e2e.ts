import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codexAdapter } from "../../benchmarks/compare/adapters/codex.ts";
import type { CompareReport } from "../../benchmarks/compare/types.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("native Codex history pages are accepted as complete measurements", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "codex-history-e2e-"));
  try {
    const output = join(dir, "report.json");
    const result = spawnSync(process.execPath, [
      "benchmarks/compare/run.ts", "--scenario", "history-page", "--impl", "codex",
      "--samples", "1", "--json", output,
    ], { cwd: root, encoding: "utf8", timeout: 900_000 });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(output, "utf8")) as CompareReport;
    assert.equal(report.methodologyVersion, 6);
    const [codex] = report.results;
    assert.equal(codex?.status, "ok", codex?.error);
    assert.deepEqual(codex.cases.map((item) => item.scale), [
      "history-latest", "history-back-120", "history-back-1000", "history-back-2500", "history-back-4500",
    ]);
    for (const [index, turnsBack] of [0, 120, 1000, 2500, 4500].entries()) {
      const historyCase = codex.cases[index];
      const metrics = historyCase.metrics;
      assert.equal(historyCase.metricSamples?.length, historyCase.samples);
      for (const sample of historyCase.metricSamples ?? []) {
        assert.ok(Number.isFinite(sample.durationMs) && sample.durationMs > 0);
        assert.ok(Math.abs(sample.openMs + sample.navigationMs - sample.durationMs) < 0.000001);
        assert.equal(sample.turnsBack, turnsBack);
        assert.equal(sample.initialMessages, 25);
        if (turnsBack === 0) assert.equal(sample.navigationMs, 0);
        else assert.ok(sample.navigationMs > 0);
      }
      const requests = Math.ceil((turnsBack * 2 + 2) / 25);
      assert.equal(metrics?.requests, requests);
      assert.equal(metrics?.messages, requests * 25);
      assert.equal(metrics?.turnsBack, turnsBack);
      assert.equal(metrics?.initialMessages, 25);
      assert.ok(Number.isFinite(metrics?.openMs) && metrics!.openMs > 0);
      assert.ok(Number.isFinite(metrics?.navigationMs) && metrics!.navigationMs >= 0);
      assert.ok(Math.abs(metrics!.openMs + metrics!.navigationMs - codex.cases[index].medianMs) < 0.000001);
      if (turnsBack === 0) assert.equal(metrics?.navigationMs, 0);
      else assert.ok(metrics!.navigationMs > 0);
    }
    assert.ok(codex.cases.every((item) => item.samples === 1 && item.medianMs > 0));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("Codex preparation checks each target binary against its generated source", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "codex-target-provenance-"));
  try {
    const source = readFileSync(join(root, "node_modules", ".cache", "bench-codex-runner", "src", "main.rs"), "utf8");
    const identity = source.match(/println!\("([a-f0-9]{64})"\)/)?.[1];
    assert.ok(identity, "prepared runner must embed its build identity");
    const sourceDir = join(dir, "node_modules", ".cache", "bench-codex-runner", "src");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "main.rs"), source);
    mkdirSync(join(dir, "references"));
    symlinkSync(join(root, "references", "codex"), join(dir, "references", "codex"), "dir");
    const targets = [join(dir, "target-one"), join(dir, "target-two")];
    const writeWorker = (target: string, value: string) => {
      mkdirSync(join(target, "release"), { recursive: true });
      const binary = join(target, "release", "codex-session-open-bench");
      writeFileSync(binary, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(value)});\n`);
      chmodSync(binary, 0o755);
    };
    const ready = (target: string) => codexAdapter.isPrepared!({
      root: dir, env: { ...process.env, CARGO_TARGET_DIR: target },
    });
    for (const target of targets) writeWorker(target, "obsolete-worker");
    assert.equal(ready(targets[0]), false);
    assert.equal(ready(targets[1]), false);
    writeWorker(targets[0], identity);
    assert.equal(ready(targets[0]), true);
    assert.equal(ready(targets[1]), false);
    writeWorker(targets[1], identity);
    writeWorker(targets[0], "different-build");
    assert.equal(ready(targets[0]), false);
    assert.equal(ready(targets[1]), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
