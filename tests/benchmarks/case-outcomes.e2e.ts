import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkerAdapter } from "../../benchmarks/compare/support/runner.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const adapterUrl = new URL("../../benchmarks/compare/support/adapter.ts", import.meta.url).href;

function fixture() {
  const parent = join(root, "temp/artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "case-outcomes-"));
  const worker = join(dir, "worker.mjs");
  const calls = join(dir, "calls.jsonl");
  writeFileSync(worker, `
    import { appendFileSync } from "node:fs";
    import { runAdapterMain } from ${JSON.stringify(adapterUrl)};
    const mode = process.env.BENCH_TEST_OUTCOME;
    let count = 0;
    await runAdapterMain(import.meta.url, {
      seed() {},
      cases: ["multi-1", "multi-256"].map(scale => ({
        id: scale, scale, measures: "Native outcome transport fixture", samples: 3,
        run() {
          const attempt = count++;
          appendFileSync(${JSON.stringify(calls)}, JSON.stringify({scale, attempt}) + "\\n");
          if (scale === "multi-256") {
            if (mode === "unexpected" && attempt === 2) throw new Error("Unexpected corrupt native response");
            if ((mode === "measured" && attempt === 2) || (mode === "warmup" && attempt === 0)) {
              return {failure: {reason: "native-bash-empty-output", sessionIds: ["bench-multi-0255"]}};
            }
          }
          return {durationMs: 10 + attempt};
        },
      })),
    });
  `);
  return {
    dir,
    calls: () => readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    run: (mode: string) => runWorkerAdapter({
      command: process.execPath, prefixArgs: [worker], cwd: root,
      env: { ...process.env, BENCH_TEST_OUTCOME: mode },
    }, dir),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("worker preserves all measured attempts after a known native failure and keeps lower scales", async () => {
  const f = fixture();
  try {
    const [lower, failed] = await f.run("measured");
    assert.equal(lower.scale, "multi-1");
    assert.equal(lower.samples, 3);
    assert.ok("medianMs" in lower);
    assert.equal(lower.medianMs, 12);
    assert.equal(failed.scale, "multi-256");
    assert.ok("sampleFailures" in failed);
    assert.equal(failed.samples, 3);
    assert.deepEqual(failed.successfulSamplesMs, [11, 13]);
    assert.deepEqual(failed.sampleFailures, [{
      sample: 2, reason: "native-bash-empty-output", sessionIds: ["bench-multi-0255"],
    }]);
    for (const key of ["medianMs", "minMs", "maxMs", "metrics", "metricSamples"]) {
      assert.equal(key in failed, false, `${key} must not rank a failed case`);
    }
    assert.deepEqual(f.calls(), ["multi-1", "multi-256"].flatMap(scale =>
      [0, 1, 2, 3].map(attempt => ({ scale, attempt })),
    ));
  } finally { f.close(); }
});

test("worker records warmup failure separately from all three measured attempts", async () => {
  const f = fixture();
  try {
    const [, failed] = await f.run("warmup");
    assert.ok("sampleFailures" in failed);
    assert.equal(failed.samples, 3);
    assert.deepEqual(failed.successfulSamplesMs, [11, 12, 13]);
    assert.deepEqual(failed.sampleFailures, [{
      sample: "warmup", reason: "native-bash-empty-output", sessionIds: ["bench-multi-0255"],
    }]);
    assert.equal("medianMs" in failed, false);
    assert.equal(f.calls().filter(item => item.scale === "multi-256").length, 4);
  } finally { f.close(); }
});

test("worker rejects unexpected native errors instead of classifying them as sample failures", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.run("unexpected"), /Unexpected corrupt native response/);
  } finally { f.close(); }
});

test("worker rejects missing benchmark payload as an infrastructure error", async () => {
  await assert.rejects(runWorkerAdapter({
    command: process.execPath, prefixArgs: ["-e", "process.stdout.write('not a benchmark payload')", "--"],
    cwd: root,
  }, root), /no bench payload/);
});

test("partial multi-session report keeps one lower-scale row and excludes the failed 256 point", async () => {
  const { buildMasterOverviewHtml } = await import("../../benchmarks/compare/chart.ts");
  const { formatCompareReport } = await import("../../benchmarks/compare/format.ts");
  const metadata = {
    methodologyVersion: 2, createdAt: "2026-12-10T00:00:00Z", commitSha: "fixture",
    host: { platform: "linux", arch: "x64", cpus: 4, cpuModel: "fixture", memoryGb: 16, nodeVersion: "26" },
  };
  const report: import("../../benchmarks/compare/types.ts").CompareReport = {
    ...metadata, scenario: "multi-session",
    results: [{
      id: "minimax-code", name: "MiniMax Code", runtime: "Node", storage: "SQLite", status: "partial",
      cases: ([1, 5, 32] as const).map((n, i) => ({
        id: n === 1 ? "concurrent-1-session" : `concurrent-${n}-sessions`, scale: `multi-${n}` as const, measures: "native tools",
        samples: n < 32 ? 5 : 3, medianMs: 100 * (i + 1), minMs: 90 * (i + 1), maxMs: 110 * (i + 1), peakRssMb: 100,
      })),
      caseFailures: [{
        id: "concurrent-256-sessions", scale: "multi-256", measures: "native tools", samples: 3,
        successfulSamplesMs: [987654, 987656],
        sampleFailures: [{ sample: 2, reason: "native-bash-empty-output", sessionIds: ["bench-multi-0255"] }],
      }],
    }],
  };
  const html = buildMasterOverviewHtml({
    sessionOpen: { ...metadata, scenario: "session-open", results: [] }, multiSession: report,
  });
  assert.equal((html.match(/>minimax-code /g) ?? []).length, 1);
  const start = html.indexOf(">minimax-code ");
  const end = html.indexOf("Bash 空输出", start);
  assert.ok(start >= 0 && end > start);
  const row = html.slice(start, end);
  assert.equal((row.match(/<circle /g) ?? []).length, 2);
  assert.equal((row.match(/<polygon /g) ?? []).length, 1);
  assert.doesNotMatch(row, /fill="#cf222e"|987654|987656/);
  assert.match(row, /256 失败 · 2\/3 成功/);
  const markdown = formatCompareReport(report);
  assert.match(markdown, /multi-1/);
  assert.match(markdown, /multi-32/);
  assert.match(markdown, /multi-256[^\n]*失败（2\/3 成功）/);
  assert.match(markdown, /样本 2：native-bash-empty-output（bench-multi-0255）/);
  assert.match(markdown, /成功样本 ms：987654, 987656/);
});

test("CLI admission rejects incomplete, mislabeled, or rank-bearing classified failures", async () => {
  const { validateCaseResults } = await import("../../benchmarks/compare/support/runner.ts");
  const failure: import("../../benchmarks/compare/types.ts").CompareCaseFailure = {
    id: "concurrent-256-sessions", scale: "multi-256", measures: "native tools", samples: 3,
    successfulSamplesMs: [100, 102],
    sampleFailures: [{ sample: 2, reason: "native-bash-empty-output", sessionIds: ["bench-multi-0128"] }],
  };
  const lower = ([1, 5, 32] as const).map(n => ({
    id: n === 1 ? "concurrent-1-session" : `concurrent-${n}-sessions`, scale: `multi-${n}` as const, measures: "native tools",
    samples: n < 32 ? 5 : 3, minMs: 90, medianMs: 100, maxMs: 110, peakRssMb: 100,
  }));
  const options = { implementationId: "minimax-code", scenario: "multi-session" as const };
  assert.doesNotThrow(() => validateCaseResults([...lower, failure], options));
  const malformed = [
    { ...failure, samples: 2 },
    { ...failure, successfulSamplesMs: [100] },
    { ...failure, successfulSamplesMs: [100, Number.NaN] },
    { ...failure, medianMs: 101 },
    { ...failure, evidence: [{ rawResult: "private native text" }] },
    { ...failure, sampleFailures: [{ ...failure.sampleFailures[0], sample: 4 }] },
    { ...failure, sampleFailures: [failure.sampleFailures[0], failure.sampleFailures[0]] },
    { ...failure, sampleFailures: [{ ...failure.sampleFailures[0], sessionIds: ["bench-multi-0256"] }] },
    { ...failure, sampleFailures: [{ ...failure.sampleFailures[0], sessionIds: ["bench-multi-0128", "bench-multi-0128"] }] },
    { ...failure, sampleFailures: [{ ...failure.sampleFailures[0], reason: "unknown-error" }] },
  ];
  for (const item of malformed) {
    assert.throws(() => validateCaseResults([...lower, item as typeof failure], options), /classified/);
  }
  assert.throws(() => validateCaseResults([failure], { ...options, implementationId: "harness" }), /classified/);
  assert.throws(() => validateCaseResults([failure], { ...options, scenario: "agent-step" }), /classified/);
});

test("worker rejects malformed benchmark JSON instead of retaining a native failure", async () => {
  await assert.rejects(runWorkerAdapter({
    command: process.execPath, prefixArgs: ["-e", "process.stdout.write('##bench##{malformed}')", "--"], cwd: root,
  }, root), SyntaxError);
});

test("native MiniMax third bash empty output is classified only with every other guard intact", async () => {
  const { startOutOfProcessMockOpenAiServer } = await import("../../benchmarks/compare/support/mock-llm-server.mjs");
  const { multiSessionToolSequence, summarizeMultiSession } = await import("../../benchmarks/compare/support/multi-session.mjs");
  const id = "bench-multi-0128";
  const envelope = {
    status: "complete", isError: false, output: "(no output)",
    data: { status: "complete", exitCode: 0 }, truncation: { truncated: false },
  };
  const raw = (value = envelope) => `<ptc_console>\n${JSON.stringify(value)}\n</ptc_console>\nNo return value.`;
  const server = await startOutOfProcessMockOpenAiServer();
  try {
    async function outcome({ result = raw(), optIn = true, read = "value_23 = 46", command = `cat out-${id}.txt` } = {}) {
      const sequence = multiSessionToolSequence().map((tool, index) => ({
        ...tool, name: "run_code",
        arguments: JSON.stringify({
          code: `console.log(await tools.${tool.name}(${index === 2 ? JSON.stringify({ command }) : tool.arguments}));`,
          description: `Benchmark ${tool.name}`,
        }),
        ...(index === 2 ? { classifyNativeBashEmptyOutput: optIn } : {}),
      }));
      await server.reset({ toolSequence: sequence, expectedHistoryText: "retained history" });
      async function post(messages: readonly unknown[]) {
        const response = await fetch(`${server.baseUrl}/chat/completions`, {
          method: "POST", headers: { "content-type": "application/json", "x-session-id": id },
          body: JSON.stringify({ messages }),
        });
        assert.equal(response.status, 200);
        await response.text();
      }
      await post([{ role: "user", content: "retained history" }]);
      for (const [index, output] of [read, "write complete", result].entries()) {
        await post([{ role: "tool", tool_call_id: `call_bench_${index * 2 + 1}`, content: output }]);
        if (index < 2) await post([{ role: "user", content: "next turn" }]);
      }
      const stats = await server.stats();
      return {
        stats,
        summarize: () => summarizeMultiSession({
          durationMs: 100, sessions: 1, turnsPerSession: 3, stats, loopDelayP99Ms: 1, loopDelayMaxMs: 1,
          allowNativeBashEmptyOutput: true, expectedSessionIds: [id],
        }),
      };
    }
    const observed = await outcome();
    assert.equal(observed.stats.totalRequests, 6);
    assert.equal(observed.stats.sessions[0].completedToolCalls, 2);
    assert.equal(observed.stats.sessions[0].nativeFailures.length, 1);
    assert.equal(observed.stats.sessions[0].nativeFailures[0].rawResult, raw());
    const classified = observed.summarize();
    assert.equal(classified.failure.reason, "native-bash-empty-output");
    assert.deepEqual(classified.failure.sessionIds, [id]);
    assert.equal("evidence" in classified.failure, false);
    assert.equal("durationMs" in classified, false);
    for (const options of [
      { optIn: false }, { read: "wrong read contents" }, { command: `cat other-${id}.txt` },
      { result: raw({ ...envelope, isError: true }) },
      { result: raw({ ...envelope, data: { status: "complete", exitCode: 1 } }) },
      { result: raw({ ...envelope, truncation: { truncated: true } }) },
      { result: "(no output)" }, { result: raw().replace("No return value.", "Unexpected suffix") },
    ]) {
      const invalid = await outcome(options);
      assert.throws(invalid.summarize, /Invalid|Expected|Missing|Unexpected/);
    }
  } finally { await server.close(); }
});

test("native Codex/T3 third exec_command empty output is classified only with every other guard intact", async () => {
  const { startOutOfProcessMockOpenAiServer } = await import("../../benchmarks/compare/support/mock-llm-server.mjs");
  const { summarizeMultiSession } = await import("../../benchmarks/compare/support/multi-session.mjs");
  const id = "bench-multi-0033";
  const emptyExec = "Chunk ID: e2783f\nWall time: 0.0634 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n";
  const server = await startOutOfProcessMockOpenAiServer();
  try {
    async function outcome({ result = emptyExec, optIn = true, read = "Process exited with code 0\nOutput:\nvalue_23 = 46\n", command = `cat out-${id}.txt` } = {}) {
      const sequence = [
        { name: "exec_command", arguments: JSON.stringify({ cmd: "cat seed.txt" }), expectedOutputIncludes: "value_23 = 46", ...(optIn ? { classifyNativeBashEmptyOutput: true } : {}) },
        { name: "exec_command", arguments: JSON.stringify({ cmd: `printf 'turn 1 for {{sessionId}}\\n' > out-{{sessionId}}.txt` }), expectedOutputIncludes: "Process exited with code 0" },
        { name: "exec_command", arguments: JSON.stringify({ cmd: command }), expectedOutputIncludes: "turn 1 for {{sessionId}}", ...(optIn ? { classifyNativeBashEmptyOutput: true } : {}) },
      ];
      await server.reset({ toolSequence: sequence, expectedHistoryText: "retained history" });
      async function post(input: readonly unknown[]) {
        const response = await fetch(`${server.baseUrl}/responses`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input }),
        });
        assert.equal(response.status, 200);
        await response.text();
      }
      await post([{ role: "user", content: `[session:${id}] retained history` }]);
      for (const [index, output] of [read, "Process exited with code 0\nOutput:\n", result].entries()) {
        await post([
          { role: "user", content: `[session:${id}] turn ${index}` },
          { type: "function_call_output", call_id: `call_${index * 2 + 1}`, output },
        ]);
        if (index < 2) await post([{ role: "user", content: `[session:${id}] next turn` }]);
      }
      const stats = await server.stats();
      return {
        stats,
        summarize: () => summarizeMultiSession({
          durationMs: 100, sessions: 1, turnsPerSession: 3, stats, loopDelayP99Ms: 1, loopDelayMaxMs: 1,
          allowNativeBashEmptyOutput: true, expectedSessionIds: [id],
        }),
      };
    }
    const observed = await outcome();
    assert.equal(observed.stats.totalRequests, 6);
    assert.equal(observed.stats.sessions[0].completedToolCalls, 2);
    assert.equal(observed.stats.sessions[0].nativeFailures.length, 1);
    assert.equal(observed.stats.sessions[0].nativeFailures[0].rawResult, emptyExec);
    const classified = observed.summarize();
    assert.equal(classified.failure.reason, "native-bash-empty-output");
    assert.deepEqual(classified.failure.sessionIds, [id]);
    const turn0Empty = await outcome({
      read: emptyExec,
      result: `Process exited with code 0\nOutput:\nturn 1 for ${id}\n`,
    });
    assert.equal(turn0Empty.stats.sessions[0].completedToolCalls, 2);
    assert.equal(turn0Empty.stats.sessions[0].nativeFailures.length, 1);
    assert.equal(turn0Empty.summarize().failure.reason, "native-bash-empty-output");
    for (const options of [
      { optIn: false }, { read: "Process exited with code 0\nOutput:\nwrong\n" }, { command: `cat other-${id}.txt` },
      { result: emptyExec.replace("code 0", "code 1") },
      { result: `${emptyExec}unexpected text\n` },
      { result: "Output:\n" },
    ]) {
      const invalid = await outcome(options);
      assert.throws(invalid.summarize, /Invalid|Expected|Missing|Unexpected/);
    }
  } finally { await server.close(); }
});
