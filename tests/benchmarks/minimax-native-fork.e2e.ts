import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseBenchPayload } from "../../benchmarks/compare/support/adapter.ts";
import type { CompareCaseMeasurement } from "../../benchmarks/compare/types.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("MiniMax concurrent sessions retain explicit native fork titles and execute their tools", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "minimax-native-fork-e2e-"));
  try {
    const worker = join(root, "benchmarks", "compare", "adapters", "minimax-code.worker.mjs");
    const fixture = join(dir, "fixture");
    const trace = join(dir, "forks.jsonl");
    const entry = join(dir, "native-entry.mjs");
    const nativeEntry = pathToFileURL(join(root, "references", "minimax-code", "dist", "benchmark-native.mjs")).href;
    writeFileSync(entry, `
      import * as native from ${JSON.stringify(nativeEntry)};
      import { appendFileSync } from "node:fs";
      export * from ${JSON.stringify(nativeEntry)};
      export async function createEmbeddedRuntimeHost(options) {
        const host = await native.createEmbeddedRuntimeHost(options);
        const fork = host.cliService.forkSession.bind(host.cliService);
        host.cliService.forkSession = async (request, ...args) => {
          const result = await fork(request, ...args);
          appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ requested: request.title, returned: result.session?.title }) + "\\n");
          return result;
        };
        return host;
      }
    `);
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, [worker, "--path", fixture, ...args], {
        cwd: root,
        env: {
          ...process.env,
          BENCH_SCENARIO: "multi-session",
          MINIMAX_CODE_ENTRY: entry,
        },
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return parseBenchPayload(result.stdout);
    };
    run("--seed");
    const measurement = run("--case", "concurrent-5-sessions", "--samples", "1") as unknown as CompareCaseMeasurement;
    const forks = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const titles = Array.from({ length: 5 }, (_, index) => `bench-multi-${String(index).padStart(4, "0")}`);
    assert.deepEqual(forks, [...titles, ...titles].map((title) => ({ requested: title, returned: title })));
    assert.equal(measurement.scale, "multi-5");
    assert.equal(measurement.samples, 1);
    assert.equal(measurement.metrics?.toolPolls, 0);
    assert.ok(measurement.medianMs > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
