import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBenchPayload } from "../../benchmarks/compare/support/adapter.ts";
import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from "../../benchmarks/compare/support/mock-llm-server.mjs";
import {
  MULTI_SESSION_MAX_SESSIONS,
  MULTI_SESSION_SEED_TURNS,
  MULTI_SESSION_STRESS_ARRIVAL_MS,
  multiSessionArrivalGate,
  summarizeMultiSession,
} from "../../benchmarks/compare/support/multi-session.mjs";
import type { CompareReport } from "../../benchmarks/compare/types.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

for (const [scenario, scale, expectedMessages] of [
  ["agent-step", "step-12-turn", 12 * 3 + 7 + 4],
  ["multi-session", "concurrent-1-session", 1 + MULTI_SESSION_SEED_TURNS * 2 + 3 + 3 * 4],
] as const) {
  test(`Harness benchmark ${scenario} runs native tools through the configured model`, () => {
    const parent = join(root, "temp", "artifacts");
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, "configured-model-e2e-"));
    try {
      const file = `benchmarks/${scenario}/${scenario}.bench.ts`;
      const fixture = join(dir, "fixture");
      const run = (...args: string[]) => {
        const result = spawnSync(process.execPath, [file, "--path", fixture, ...args], {
          cwd: root, encoding: "utf8", timeout: 120_000,
        });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        return parseBenchPayload(result.stdout);
      };
      run("--seed");
      const measurement = run("--case", scale, "--single-sample");
      assert.equal(measurement.case, scale);
      assert.partialDeepStrictEqual(measurement.metrics, { messages: expectedMessages });
      assert.ok(typeof measurement.durationMs === "number" && measurement.durationMs > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("multi-session stress arrivals stay spaced after a stalled benchmark worker", async () => {
  const arrivals = multiSessionArrivalGate(MULTI_SESSION_MAX_SESSIONS);
  const times = [1, 2].map(async (index) => {
    await arrivals(index);
    return performance.now();
  });
  await Promise.resolve();
  const lock = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(lock, 0, 0, MULTI_SESSION_STRESS_ARRIVAL_MS * 2);
  const [first, second] = await Promise.all(times);
  assert.ok(second - first >= MULTI_SESSION_STRESS_ARRIVAL_MS - 5);
});

test("session-open reports a verified transcript with the requested sample count", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "compare-e2e-"));
  try {
    const output = join(dir, "report.json");
    const result = spawnSync(process.execPath, [
      "benchmarks/compare/run.ts", "--scenario", "session-open", "--impl", "harness",
      "--samples", "1", "--json", output,
    ], { cwd: root, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(output, "utf8")) as CompareReport;
    assert.equal(report.scenario, "session-open");
    const [harness] = report.results;
    assert.equal(harness?.status, "ok", harness?.error);
    for (const [scale, expectedMessages] of [["empty", 0], ["240", 30], ["5000", 30]] as const) {
      const measurement = harness.cases.find((item) => item.scale === scale);
      assert.equal(measurement?.metrics?.messages, expectedMessages, scale);
      assert.equal(measurement.samples, 1);
      assert.ok(measurement.medianMs > 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Harness history navigation counts every default page through each target", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "history-navigation-e2e-"));
  try {
    const output = join(dir, "report.json");
    const result = spawnSync(process.execPath, [
      "benchmarks/compare/run.ts", "--scenario", "history-page", "--impl", "harness",
      "--samples", "2", "--json", output,
    ], { cwd: root, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(readFileSync(output, "utf8")) as CompareReport;
    assert.equal(report.methodologyVersion, 6);
    const [harness] = report.results;
    assert.equal(harness?.status, "ok", harness?.error);
    const expected = [[0, 1], [120, 9], [1000, 67], [2500, 167], [4500, 301]];
    assert.deepEqual(harness.cases.map(({ metrics }) => [metrics?.turnsBack, metrics?.requests]), expected);
    for (const { samples, medianMs, metricSamples } of harness.cases) {
      assert.equal(samples, 2);
      assert.ok(medianMs > 0);
      assert.ok(metricSamples);
      assert.equal(metricSamples.length, 2);
      for (const sample of metricSamples) {
        assert.equal(sample.initialMessages, 30);
        assert.equal(sample.requests === 1, sample.navigationMs === 0);
        assert.ok(sample.openMs > 0);
        assert.ok(Math.abs(sample.durationMs - sample.openMs - sample.navigationMs) < 0.000001);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an uninitialized reference leaves a report and a failing exit status", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "compare-e2e-"));
  try {
    const output = join(dir, "report.json");
    const result = spawnSync(process.execPath, [
      join(root, "benchmarks", "compare", "run.ts"), "--scenario", "agent-step", "--impl", "t3code",
      "--json", output,
    ], { cwd: dir, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(readFileSync(output, "utf8")) as CompareReport;
    assert.equal(report.scenario, "agent-step");
    assert.equal(report.results[0]?.status, "skipped");
    assert.ok(report.results[0].error);
    assert.deepEqual(report.results[0].cases, []);
    assert.match(result.stdout, /\*\*t3code\*\* \(skipped\) — Submodule references\/t3code is not initialized/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preparation refreshes old dependencies and reuses only a current marker", () => {
  const parent = join(root, "temp", "artifacts");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "prepare-e2e-"));
  try {
    const repo = join(dir, "references", "t3code");
    const cache = join(dir, "node_modules", ".cache", "bench-prepared");
    const bin = join(dir, "bin");
    const recorded = join(dir, "installs.log");
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    mkdirSync(cache, { recursive: true });
    mkdirSync(bin);
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    git("init", "--quiet");
    const advance = () => git(
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "--quiet", "-m", "new reference",
    );
    advance();
    writeFileSync(join(cache, "t3code.json"), JSON.stringify({ refCommit: git("rev-parse", "HEAD").trim() }));
    writeFileSync(join(bin, "pnpm"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$BENCH_TEST_INSTALL_LOG"\n', { mode: 0o755 });

    const prepare = (scenario = "session-open") => {
      const result = spawnSync(process.execPath, [
        join(root, "benchmarks", "compare", "run.ts"),
        "--prepare-only", "--impl", "t3code", "--scenario", scenario,
      ], {
        cwd: dir, encoding: "utf8", timeout: 30_000,
        env: {
          ...process.env, PATH: [bin, process.env.PATH].join(delimiter), BENCH_TEST_INSTALL_LOG: recorded,
        },
      });
      assert.equal(result.status, 0, result.stderr);
    };
    const installs = () => readFileSync(recorded, "utf8").trim().split("\n");
    prepare();
    assert.deepEqual(installs(), ["install --frozen-lockfile --ignore-scripts"]);
    prepare();
    assert.equal(installs().length, 1);
    prepare("web-stream-render");
    assert.equal(installs().length, 2);
    advance();
    prepare();
    assert.equal(installs().length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Chat benchmark does not count auxiliary token-count requests as generation", async () => {
  const server = await startMockOpenAiServer({ expectedOutputIncludes: "the seed value" });
  try {
    const post = (path: string, messages: readonly unknown[] = []) => fetch(`${server.baseUrl}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    const unsupported = await post("responses/input_tokens");
    assert.equal(unsupported.status, 404);
    await unsupported.text();
    const call = await post("chat/completions", [{ role: "user", content: "Read the seed." }]);
    assert.match(await call.text(), /call_bench_step_1/);
    const reply = await post("chat/completions", [
      { role: "tool", tool_call_id: "call_bench_step_1", content: "the seed value" },
    ]);
    assert.match(await reply.text(), /Done/);
    assert.ok(server.transitionMs() >= 0);
  } finally {
    await server.close();
  }
});

test("the Responses benchmark validates conversation history and native tool completion", async () => {
  const expectedHistoryText = 'Seeded user asks about "pagination".\nKeep the existing order.';
  const latestHistoryText = "Seeded assistant confirms the existing cursor format.";
  const server = await startOutOfProcessMockOpenAiServer({
    toolName: "exec_command",
    toolArguments: JSON.stringify({ cmd: "cat seed.txt" }),
    expectedOutputIncludes: "value_23 = 46",
    expectedHistoryText: [expectedHistoryText, latestHistoryText],
  });
  try {
    async function respond(session: string, input: readonly unknown[]) {
      const response = await fetch(`${server.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": session },
        body: JSON.stringify({ input }),
      });
      assert.equal(response.status, 200);
      return response.text();
    }
    await respond("missing", [{ role: "user", content: "Read the seed file." }]);
    const streamed = await respond("missing", [{ type: "function_call_output", call_id: "call_1", output: "value_23 = 46" }]);
    assert.match(streamed, /event: response.output_item.added[\s\S]*event: response.output_text.delta[\s\S]*event: response.output_item.done/);
    assert.match(streamed, /"end_turn":true/);
    const seededInput = [
      { role: "user", content: [{ type: "input_text", text: expectedHistoryText }] },
      { role: "assistant", content: latestHistoryText },
      { role: "user", content: "Read the seed file." },
    ];
    await respond("seeded", seededInput);
    await respond("partial", [seededInput[0], seededInput[2]]);
    await respond("running", seededInput);
    await respond("running", [{
      type: "function_call_output",
      call_id: "call_1",
      output: "Wall time: 10.02 seconds\nProcess running with session ID 73060\nOutput:\nvalue_23 = 46",
    }]);
    const stats = await server.stats();
    assert.equal(stats.sessions[0].completedToolCalls, 1);
    assert.deepEqual(stats.sessions[0].toolValidationFailures, ["First request did not carry the seeded conversation"]);
    assert.deepEqual(stats.sessions[1].toolValidationFailures, []);
    assert.deepEqual(stats.sessions[2].toolValidationFailures, ["First request did not carry the seeded conversation"]);
    assert.equal(stats.sessions[3].completedToolCalls, 0);
    assert.match(stats.sessions[3].toolValidationFailures[0], /Process running with session ID 73060/);
  } finally {
    await server.close();
  }
});

test("the mock model worker exits with the benchmark process", async () => {
  const moduleUrl = new URL("../../benchmarks/compare/support/mock-llm-server.mjs", import.meta.url);
  const benchmark = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { startMockOpenAiServer, startOutOfProcessMockOpenAiServer } from ${JSON.stringify(moduleUrl.href)};
    const server = await startOutOfProcessMockOpenAiServer();
    process.stdout.write(server.baseUrl, () => process.exit(0));
  `], { cwd: root, encoding: "utf8", timeout: 10_000 });
  assert.equal(benchmark.status, 0, benchmark.stderr);
  assert.match(benchmark.stdout, /^http:\/\/127\.0\.0\.1:/);
  await assert.rejects(fetch(new URL("/_stats", benchmark.stdout), {
    signal: AbortSignal.timeout(2_000),
  }), TypeError);
});

test("the Responses benchmark waits for a native command through multiple polls", async () => {
  const server = await startOutOfProcessMockOpenAiServer({
    waitForNativeCommands: true,
    toolSequence: [
      { name: "exec_command", arguments: '{"cmd":"cat seed.txt"}', expectedOutputIncludes: "value_23 = 46" },
      { name: "exec_command", arguments: '{"cmd":"cat out.txt"}' },
    ],
  });
  try {
    async function respond(input: readonly unknown[]) {
      const response = await fetch(`${server.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
      });
      assert.equal(response.status, 200);
      return response.text();
    }
    const user = { role: "user", content: "Run the next command." };
    const result = (callId: string, output: string) => ({ type: "function_call_output", call_id: callId, output });
    await respond([user]);
    for (const [callId, chunk, pollId] of [
      ["call_1", "value_23 = ", "call_2"],
      ["call_2", "46", "call_3"],
    ]) {
      const pending = await respond([result(callId, `Process running with session ID 73060\nOutput:\n${chunk}`)]);
      const events = [...pending.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]!));
      const tool = events.find((event) => event.item?.type === "function_call")?.item;
      assert.equal(tool?.call_id, pollId);
      assert.equal(tool.name, "write_stdin");
      assert.equal(JSON.parse(tool.arguments).session_id, 73060);
      assert.equal((await server.stats()).sessions[0].completedToolCalls, 0);
    }
    const done = await respond([result("call_3", "Process exited with code 0\nOutput:\n")]);
    assert.match(done, /"end_turn":true/);
    const stats = await server.stats();
    assert.equal(stats.totalRequests, 4);
    assert.equal(stats.sessions[0].toolPolls, 2);
    assert.equal(stats.sessions[0].completedToolCalls, 1);
    assert.deepEqual(stats.sessions[0].toolValidationFailures, []);
    assert.equal(stats.transitionsMs.length, 1);
    assert.equal(summarizeMultiSession({
      durationMs: 100,
      sessions: 1,
      turnsPerSession: 1,
      stats,
      loopDelayP99Ms: 0,
      loopDelayMaxMs: 0,
    }).metrics.toolPolls, 2);
    assert.match(await respond([user]), /cat out\.txt/);
  } finally {
    await server.close();
  }
});
