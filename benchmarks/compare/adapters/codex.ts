import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assistantTurnText,
  LARGE_TURNS,
  TURNS,
  userTurnText,
} from "../../session-open/workload.ts";
import { MULTI_SESSION_SEED_FILE_CONTENT, MULTI_SESSION_STRESS_ARRIVAL_MS } from "../support/multi-session.mjs";
import { startOutOfProcessMockOpenAiServer } from "../support/mock-llm-server.mjs";
import { runWorkerAdapter } from "../support/runner.ts";
import type { CompareAdapterSpec } from "../types.ts";

function resolveCargo(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync("which", ["cargo"], { env, encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function codexRunnerDir(root: string): string {
  return join(root, "node_modules", ".cache", "bench-codex-runner");
}

function codexRunnerBin(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const targetDir = env.CARGO_TARGET_DIR?.trim() || join(codexRunnerDir(root), "target");
  return join(targetDir, "release", "codex-session-open-bench");
}

function extractPatches(cargoTomlPath: string): string {
  const text = readFileSync(cargoTomlPath, "utf8");
  const idx = text.indexOf("[patch.crates-io]");
  return idx === -1 ? "" : text.slice(idx);
}

const NATIVE_SCENARIOS_RS = readFileSync(
  new URL("./codex-native-scenarios.rs.in", import.meta.url),
  "utf8",
).replace("__SEED_FILE_CONTENT__", JSON.stringify(MULTI_SESSION_SEED_FILE_CONTENT));

const MAIN_RS = `use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use codex_config::LoaderOverrides;
use codex_core::config::{Config, ConfigBuilder, ConfigOverrides, Constrained, Permissions};
use codex_core::{CodexAppsToolsCache, NewThread, ThreadManager, ThreadStoreBuilder, build_startup_models, passthrough_image_store};
use codex_exec_server::EnvironmentManager;
use codex_extension_api::empty_extension_registry;
use codex_home::CodexHomeUserInstructionsProvider;
use codex_history::{ResponseItemEnvelope, RolloutItem, RolloutLine};
use codex_login::CodexAuth;
use codex_model_provider_info::{WireApi, built_in_model_providers};
use codex_models_manager::{bundled_models_response, manager::ModelCatalogSettings};
use codex_protocol::config_types::WebSearchMode;
use codex_protocol::models::{ContentItem, PermissionProfile, ResponseItem};
use codex_protocol::mcp::ClientMcpExtensions;
use codex_protocol::protocol::{AskForApproval, SessionMeta, SessionMetaLine, SessionSource};

const TURNS_240: usize = ${String(TURNS)};
const TURNS_5000: usize = ${String(LARGE_TURNS)};
const OPEN_USER_TEXTS: [&str; TURNS_5000] = [${Array.from({ length: LARGE_TURNS }, (_, i) => JSON.stringify(userTurnText(i))).join(", ")}];
const OPEN_ASST_TEXTS: [&str; TURNS_5000] = [${Array.from({ length: LARGE_TURNS }, (_, i) => JSON.stringify(assistantTurnText(i))).join(", ")}];

fn rollout_file(base: &str, turns: usize) -> PathBuf {
    PathBuf::from(format!("{base}-{turns}")).join("rollout.jsonl")
}


fn seed_session(path: &Path, turns: usize) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut lines = String::new();
    let meta = SessionMeta {
        timestamp: "2026-06-20T00:00:00.000Z".to_string(),
        cwd: PathBuf::from("/workspace"),
        originator: "bench".to_string(),
        cli_version: "bench".to_string(),
        ..SessionMeta::default()
    };
    let meta_line = RolloutLine {
        timestamp: "2026-06-20T00:00:00.000Z".to_string(),
        ordinal: Some(0),
        item: RolloutItem::SessionMeta(Box::new(SessionMetaLine { meta, git: None })),
    };
    lines.push_str(&serde_json::to_string(&meta_line)?);
    lines.push('\\n');

    let mut ordinal: u64 = 1;
    for index in 0..turns {
        let user_line = RolloutLine {
            timestamp: "2026-06-20T00:00:00.000Z".to_string(),
            ordinal: Some(ordinal),
            item: RolloutItem::ResponseItem(ResponseItemEnvelope {
                item: ResponseItem::Message {
                    encrypted_content: None,
                    status: None,
                    id: None,
                    role: "user".to_string(),
                    content: vec![ContentItem::InputText {
                        text: OPEN_USER_TEXTS[index].to_string(),
                    }],
                    phase: None,
                    internal_chat_message_metadata_passthrough: None,
                },
                metadata: None,
            }),
        };
        ordinal += 1;
        lines.push_str(&serde_json::to_string(&user_line)?);
        lines.push('\\n');

        let asst_line = RolloutLine {
            timestamp: "2026-06-20T00:00:00.000Z".to_string(),
            ordinal: Some(ordinal),
            item: RolloutItem::ResponseItem(ResponseItemEnvelope {
                item: ResponseItem::Message {
                    encrypted_content: None,
                    status: None,
                    id: None,
                    role: "assistant".to_string(),
                    content: vec![ContentItem::OutputText {
                        text: OPEN_ASST_TEXTS[index].to_string(),
                        annotations: None,
                        logprobs: None,
                    }],
                    phase: None,
                    internal_chat_message_metadata_passthrough: None,
                },
                metadata: None,
            }),
        };
        ordinal += 1;
        lines.push_str(&serde_json::to_string(&asst_line)?);
        lines.push('\\n');
    }
    fs::write(path, lines)?;
    Ok(())
}


fn peak_rss_mb() -> f64 {
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) != 0 {
            return 0.0;
        }
        let max_rss = usage.ru_maxrss as f64;
        if cfg!(target_os = "macos") {
            max_rss / 1024.0 / 1024.0
        } else {
            max_rss / 1024.0
        }
    }
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(|a, b| a.total_cmp(b));
    let mid = values.len() / 2;
    if values.len() % 2 == 0 {
        (values[mid - 1] + values[mid]) / 2.0
    } else {
        values[mid]
    }
}

async fn run_case(
    id: &str,
    scale: &str,
    measures: &str,
    path: &Path,
    samples: usize,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let turns = match scale { "empty" => 0, "240" => TURNS_240, "5000" => TURNS_5000, _ => return Err("unknown open scale".into()) };
    if samples == 0 { return Err("samples must be positive".into()); }
    let temp_dir = tempfile::tempdir_in(path.parent().ok_or("fixture parent missing")?)?;
    let codex_home = temp_dir.path().join("codex-home");
    let cwd = temp_dir.path().join("workspace");
    fs::create_dir_all(&codex_home)?;
    fs::create_dir_all(&cwd)?;
    let config = build_bench_config(&codex_home, &cwd, "http://127.0.0.1:1/v1".to_string()).await?;
    let auth_manager = codex_core::test_support::auth_manager_from_auth_with_home(
        CodexAuth::from_api_key("test-key"), config.codex_home.to_path_buf(),
    );
    let startup = build_startup_models(
        &config, Arc::clone(&auth_manager), "bench-install".to_string(),
        Arc::new(ModelCatalogSettings::default()),
    );
    let thread_store = ThreadStoreBuilder::from_config(&config, None).build();
    let thread_manager = ThreadManager::new(
        &config, startup, CodexAppsToolsCache::default(), SessionSource::Exec,
        Arc::new(EnvironmentManager::default_for_tests()), empty_extension_registry(),
        Arc::new(CodexHomeUserInstructionsProvider::new(config.codex_home.clone())),
        None, passthrough_image_store(), thread_store, None, None, None,
    );
    let expected: Vec<serde_json::Value> = ((turns * 2).saturating_sub(30)..turns * 2)
        .map(|index| {
            let turn = index / 2;
            if index % 2 == 0 {
                serde_json::json!({ "role": "user", "text": OPEN_USER_TEXTS[turn] })
            } else {
                serde_json::json!({ "role": "assistant", "text": OPEN_ASST_TEXTS[turn] })
            }
        }).collect();
    let mut durations = Vec::with_capacity(samples);
    for sample in 0..=samples {
        let sample_path = temp_dir.path().join("sample-rollout.jsonl");
        fs::copy(path, &sample_path)?;
        let start = Instant::now();
        let NewThread { thread_id, thread, .. } = thread_manager
            .resume_legacy_thread_from_rollout(
                config.clone(), sample_path, Arc::clone(&auth_manager), None,
                ClientMcpExtensions::default(),
            ).await?;
        let snapshot = thread.conversation_history_snapshot().await;
        let mut messages = std::collections::VecDeque::with_capacity(30);
        for item in snapshot.items() {
            if let ResponseItem::Message { role, .. } = item {
                if role == "user" || role == "assistant" {
                    if messages.len() == 30 { messages.pop_front(); }
                    messages.push_back(item);
                }
            }
        }
        let latest: Vec<serde_json::Value> = messages.into_iter().filter_map(|item| {
            let ResponseItem::Message { role, content, .. } = item else { return None; };
            if role != "user" && role != "assistant" { return None; }
            let text: String = content.iter().filter_map(|part| match part {
                ContentItem::InputText { text } | ContentItem::OutputText { text, .. } => Some(text.as_str()),
                _ => None,
            }).collect();
            Some(serde_json::json!({ "role": role, "text": text }))
        }).collect();
        let serialized = serde_json::to_string(&latest)?;
        std::hint::black_box(&serialized);
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        if latest != expected { return Err("restored latest page differs from shared fixture".into()); }
        thread.shutdown_and_wait().await?;
        thread_manager.remove_thread(&thread_id).await;
        if sample > 0 { durations.push(elapsed); }
    }
    let min_ms = durations.iter().copied().fold(f64::INFINITY, f64::min);
    let max_ms = durations.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let median_ms = median(&mut durations);
    let storage_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(serde_json::json!({
        "scale": scale,
        "id": id,
        "measures": measures,
        "samples": samples,
        "medianMs": median_ms,
        "minMs": min_ms,
        "maxMs": max_ms,
        "peakRssMb": peak_rss_mb(),
        "storageBytes": storage_bytes,
    }))
}


async fn build_bench_config(
    codex_home: &Path,
    cwd: &Path,
    server_base_url: String,
) -> anyhow::Result<Config> {
    let mut config = ConfigBuilder::default()
        .loader_overrides(LoaderOverrides::without_managed_config_for_tests())
        .codex_home(codex_home.to_path_buf())
        .harness_overrides(ConfigOverrides {
            cwd: Some(cwd.to_path_buf()),
            model: Some("gpt-5.5".to_string()),
            ephemeral: Some(false),
            ..ConfigOverrides::default()
        })
        .build()
        .await?;

    let mut provider = built_in_model_providers(None)["openai"].clone();
    provider.base_url = Some(server_base_url);
    provider.wire_api = WireApi::Responses;
    provider.supports_websockets = false;
    provider.requires_openai_auth = false;
    provider.stream_max_retries = Some(0);
    provider.request_max_retries = Some(0);
    config.model_provider = provider;

    config.model_catalog = Some(bundled_models_response()?);
    config.analytics_enabled = Some(false);
    config.web_search_mode = Constrained::allow_any(WebSearchMode::Disabled);
    config.mcp_servers = Constrained::allow_any(HashMap::new());
    config.permissions = Permissions::from_approval_and_profile(
        Constrained::allow_any(AskForApproval::Never),
        Constrained::allow_any(PermissionProfile::Disabled),
    )?;
    Ok(config)
}


${NATIVE_SCENARIOS_RS}

fn main() {
    if env::args().any(|argument| argument == "--build-identity") {
        println!("__BENCH_BUILD_IDENTITY__");
        return;
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(codex_async_utils::THREAD_STACK_SIZE_BYTES)
        .build()
        .expect("benchmark runtime")
        .block_on(run_bench());
}

async fn run_bench() {
    codex_utils_rustls_provider::ensure_rustls_crypto_provider();
    let scenario = env::var("BENCH_SCENARIO").unwrap_or_else(|_| "session-open".to_string());
    let args: Vec<String> = env::args().collect();
    let has_flag = |flag: &str| args.iter().any(|a| a == flag);
    let flag_val = |flag: &str| -> Option<String> {
        args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
    };
    if has_flag("--list") {
        let payload = if scenario == "session-open" {
            serde_json::json!({ "cases": [
            {
                "id": "open-empty-session",
                "scale": "empty",
                "measures": "恢复空原生线程并物化最新消息",
                "samples": 10
            },
            {
                "id": "open-240-turn",
                "scale": "240",
                "measures": "恢复 240 轮原生线程并物化最新 30 条消息",
                "samples": 10
            },
            {
                "id": "open-5000-batch",
                "scale": "5000",
                "measures": "恢复 5,000 轮原生线程并物化最新 30 条消息",
                "samples": 5
            }
        ] })
        } else if scenario == "history-page" {
            serde_json::json!({"cases": [
                {"id": "history-latest", "scale": "history-latest", "measures": "从最新原生 SQLite 历史以每页 25 条向上导航至倒数 0 轮；含线程读取、全部分页和 JSON 物化，不含 RPC/渲染", "samples": 8},
                {"id": "history-back-120", "scale": "history-back-120", "measures": "从最新原生 SQLite 历史以每页 25 条向上导航至倒数 120 轮；含线程读取、全部分页和 JSON 物化，不含 RPC/渲染", "samples": 8},
                {"id": "history-back-1000", "scale": "history-back-1000", "measures": "从最新原生 SQLite 历史以每页 25 条向上导航至倒数 1000 轮；含线程读取、全部分页和 JSON 物化，不含 RPC/渲染", "samples": 8},
                {"id": "history-back-2500", "scale": "history-back-2500", "measures": "从最新原生 SQLite 历史以每页 25 条向上导航至倒数 2500 轮；含线程读取、全部分页和 JSON 物化，不含 RPC/渲染", "samples": 8},
                {"id": "history-back-4500", "scale": "history-back-4500", "measures": "从最新原生 SQLite 历史以每页 25 条向上导航至倒数 4500 轮；含线程读取、全部分页和 JSON 物化，不含 RPC/渲染", "samples": 8}
            ]})
        } else if scenario == "agent-step" {
            serde_json::json!({"cases":[
                {
                    "id": "step-12-turn",
                    "scale": "step-12-turn",
                    "measures": "Native file read tool transition after 12 turns",
                    "samples": 5
                },
                {
                    "id": "step-120-turn",
                    "scale": "step-120-turn",
                    "measures": "Native file read tool transition after 120 turns",
                    "samples": 5
                }
            ]})
        } else {
            serde_json::json!({"cases":[
                {
                    "id": "concurrent-1-session",
                    "scale": "multi-1",
                    "measures": "Native concurrent read/write/command turns",
                    "samples": 5
                },
                {
                    "id": "concurrent-5-sessions",
                    "scale": "multi-5",
                    "measures": "Native concurrent read/write/command turns",
                    "samples": 5
                },
                {
                    "id": "concurrent-32-sessions",
                    "scale": "multi-32",
                    "measures": "Native concurrent read/write/command turns",
                    "samples": 3
                },
                {
                    "id": "concurrent-256-sessions",
                    "scale": "multi-256",
                    "measures": "Native concurrent read/write/command turns (${String(MULTI_SESSION_STRESS_ARRIVAL_MS)}ms between session admissions)",
                    "samples": 3
                }
            ]})
        };
        println!("##bench##{payload}");
        return;
    }
    let Some(base_path) = flag_val("--path") else {
        eprintln!("--path is required");
        std::process::exit(1);
    };
    let result: Result<serde_json::Value, Box<dyn std::error::Error>> = async {
        if has_flag("--seed") {
            for turns in [0usize, 20, TURNS_240, TURNS_5000] {
                seed_session(&rollout_file(&base_path, turns), turns)?;
            }
            seed_step(&rollout_file(&base_path, 12), 12)?;
            seed_step(&rollout_file(&base_path, 120), 120)?;
            return Ok(serde_json::json!({ "seeded": base_path }));
        }
        let id = flag_val("--case").ok_or("--case is required")?;
        let samples = flag_val("--samples")
            .map(|value| value.parse::<usize>())
            .transpose()?;
        if scenario == "history-page" {
            let scale = match id.as_str() {
                "history-latest" | "history-back-120" | "history-back-1000" |
                "history-back-2500" | "history-back-4500" => id.as_str(),
                _ => return Err("unknown history case".into()),
            };
            return Ok(run_native_history(
                &id,
                scale,
                "Native SQLite history, default app-server page size 25, thread read, all upward requests and JSON materialization; no RPC/render",
                &base_path,
                samples.unwrap_or(8),
            )
            .await?);
        }
        if scenario == "agent-step" {
            let turns = match id.as_str() {
                "step-12-turn" => 12,
                "step-120-turn" => 120,
                _ => return Err("unknown step case".into()),
            };
            return Ok(run_native_turns(
                &id,
                &id,
                "Native file read tool transition",
                &base_path,
                samples.unwrap_or(5),
                1,
                turns,
            )
            .await?);
        }
        if scenario == "multi-session" {
            let sessions = match id.as_str() {
                "concurrent-1-session" => 1,
                "concurrent-5-sessions" => 5,
                "concurrent-32-sessions" => 32,
                "concurrent-256-sessions" => 256,
                _ => return Err("unknown multi case".into()),
            };
            return Ok(run_native_turns(
                &id,
                &format!("multi-{sessions}"),
                if sessions == 256 {
                    "Native concurrent read/write/command turns (${String(MULTI_SESSION_STRESS_ARRIVAL_MS)}ms between session admissions)"
                } else {
                    "Native concurrent read/write/command turns"
                },
                &base_path,
                samples.unwrap_or(if sessions < 32 { 5 } else { 3 }),
                sessions,
                20,
            )
            .await?);
        }
        let (scale, turns, default_samples, measures) = match id.as_str() {
            "open-empty-session" => ("empty", 0, 10, "恢复空原生线程并物化最新消息"),
            "open-240-turn" => (
                "240",
                TURNS_240,
                10,
                "恢复 240 轮原生线程并物化最新 30 条消息",
            ),
            "open-5000-batch" => (
                "5000",
                TURNS_5000,
                5,
                "恢复 5,000 轮原生线程并物化最新 30 条消息",
            ),
            _ => return Err(format!("unknown case: {id}").into()),
        };
        run_case(
            &id,
            scale,
            measures,
            &rollout_file(&base_path, turns),
            samples.unwrap_or(default_samples),
        )
        .await
    }
    .await;
    match result {
        Ok(payload) => println!("##bench##{payload}"),
        Err(error) => {
            println!(
                "##bench##{}",
                serde_json::json!({ "error": error.to_string() })
            );
            std::process::exit(1);
        }
    }
}
`;

function runnerBuild(root: string) {
  const reference = execFileSync("git", ["-C", join(root, "references", "codex"), "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const identity = createHash("sha256").update(MAIN_RS).update(reference).digest("hex");
  return { identity, source: MAIN_RS.replace("__BENCH_BUILD_IDENTITY__", identity) };
}

function binaryMatchesBuild(root: string, env: NodeJS.ProcessEnv, identity: string): boolean {
  try {
    return execFileSync(codexRunnerBin(root, env), ["--build-identity"], {
      env, encoding: "utf8", timeout: 10_000,
    }).trim() === identity;
  } catch {
    return false;
  }
}

export const codexAdapter: CompareAdapterSpec = {
  id: "codex",
  name: "codex",
  runtime: "Rust (native release)",
  storage: scenario => scenario === "history-page" ? "SQLite item index + JSONL rollout" : "JSONL rollout (codex-rollout)",
  submodulePath: "references/codex",
  isPrepared({ root, env }) {
    const mainRs = join(codexRunnerDir(root), "src", "main.rs");
    const build = runnerBuild(root);
    return (
      existsSync(codexRunnerBin(root, env)) &&
      existsSync(mainRs) &&
      readFileSync(mainRs, "utf8") === build.source &&
      binaryMatchesBuild(root, env, build.identity)
    );
  },
  prepare({ root, env, exec }) {
    if (!resolveCargo(env)) throw new Error("cargo binary not found in PATH");
    const codexRs = join(root, "references", "codex", "codex-rs");
    const crateDir = codexRunnerDir(root);
    mkdirSync(join(crateDir, "src"), { recursive: true });
    const patches = extractPatches(join(codexRs, "Cargo.toml"));
    const cargoToml = [
      "[package]",
      'name = "codex-session-open-bench"',
      'version = "0.1.0"',
      'edition = "2024"',
      "",
      "[dependencies]",
      `codex-async-utils = { path = ${JSON.stringify(join(codexRs, "async-utils"))} }`,
      `codex-core = { path = ${JSON.stringify(join(codexRs, "core"))} }`,
      `codex-config = { path = ${JSON.stringify(join(codexRs, "config"))} }`,
      `codex-exec-server = { path = ${JSON.stringify(join(codexRs, "exec-server"))} }`,
      `codex-extension-api = { path = ${JSON.stringify(join(codexRs, "ext/extension-api"))} }`,
      `codex-home = { path = ${JSON.stringify(join(codexRs, "codex-home"))} }`,
      `codex-login = { path = ${JSON.stringify(join(codexRs, "login"))} }`,
      `codex-model-provider-info = { path = ${JSON.stringify(join(codexRs, "model-provider-info"))} }`,
      `codex-models-manager = { path = ${JSON.stringify(join(codexRs, "models-manager"))} }`,
      `codex-thread-store = { path = ${JSON.stringify(join(codexRs, "thread-store"))} }`,
      `codex-utils-rustls-provider = { path = ${JSON.stringify(join(codexRs, "utils/rustls-provider"))} }`,
      `codex-state = { path = ${JSON.stringify(join(codexRs, "state"))} }`,
      `codex-history = { path = ${JSON.stringify(join(codexRs, "history"))} }`,
      `codex-protocol = { path = ${JSON.stringify(join(codexRs, "protocol"))} }`,
      'tokio = { version = "1", features = ["rt-multi-thread", "macros"] }',
      'reqwest = { version = "0.12", default-features = false, features = ["json", "rustls-tls"] }',
      'anyhow = "1"',
      'tempfile = "3"',
      'serde_json = "1"',
      'libc = "0.2"',
      "",
      patches,
    ].join("\n");
    const cargoTomlText = `${cargoToml}\n`;
    const cargoTomlPath = join(crateDir, "Cargo.toml");
    if (!existsSync(cargoTomlPath) || readFileSync(cargoTomlPath, "utf8") !== cargoTomlText) {
      writeFileSync(cargoTomlPath, cargoTomlText);
    }
    const build = runnerBuild(root);
    const mainRsPath = join(crateDir, "src", "main.rs");
    if (!existsSync(mainRsPath) || readFileSync(mainRsPath, "utf8") !== build.source) {
      writeFileSync(mainRsPath, build.source);
    }
    const lockDst = join(crateDir, "Cargo.lock");
    const lockSrc = join(codexRs, "Cargo.lock");
    if (existsSync(lockSrc)) {
      const srcBytes = readFileSync(lockSrc);
      if (!existsSync(lockDst) || !readFileSync(lockDst).equals(srcBytes)) {
        copyFileSync(lockSrc, lockDst);
      }
    }
    exec("cargo", ["build", "--release"], { cwd: crateDir, timeoutMs: 3_600_000 });
    if (!binaryMatchesBuild(root, env, build.identity)) {
      throw new Error("Codex benchmark binary does not match its source and reference after build");
    }
  },
  async run({ root, workDir, scenario, samplesOverride, env }) {
    const bin = codexRunnerBin(root, env);
    if (!existsSync(bin)) {
      throw new Error(`Missing built binary: ${bin} (run with --prepare)`);
    }
    if (!binaryMatchesBuild(root, env, runnerBuild(root).identity)) {
      throw new Error(`Stale Codex benchmark binary: ${bin} (run with --prepare)`);
    }
    const server = scenario === "agent-step" || scenario === "multi-session"
      ? await startOutOfProcessMockOpenAiServer({ model: "gpt-5.5" }) : undefined;
    try {
      return await runWorkerAdapter(
        { command: bin, cwd: workDir, env: { ...env, BENCH_SCENARIO: scenario, BENCH_MULTI_SESSION_STRESS_ARRIVAL_MS: String(MULTI_SESSION_STRESS_ARRIVAL_MS), ...(server ? { BENCH_MOCK_URL: server.baseUrl } : {}) } },
        workDir,
        samplesOverride,
      );
    } finally {
      await server?.close();
    }
  },
};
