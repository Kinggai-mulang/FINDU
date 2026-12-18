//! Embedded local MCP (Model Context Protocol) Streamable HTTP server and `--mcp-stdio` bridge for FINDU.
//!
//! Security & architecture invariants:
//! - Strictly binds to `127.0.0.1:<port>` (never `0.0.0.0`) and validates loopback `Host` / `Origin` headers.
//! - Protects requests with a local Bearer token by default (configurable in UI).
//! - Passwords are NEVER returned, logged in audit entries, or exposed to LLMs (`reveal_account_password` is never exposed).
//! - Shares live `StreamHub`, `LiveHub`, `Products`, and `NativeRuntime` directly in-process so every MCP action
//!   is immediately visible in the desktop UI with zero config drift.

use crate::{
    bias_compare,
    live_hub::LiveHub,
    mcp_docs,
    native::NativeRuntime,
    paths::RuntimePaths,
    product_compare, product_convert,
    products::{self, Products},
    reference::{
        self, CustomTruthMapping, ReferenceTruthStore, TruthAlignMode, TruthAlignOptions, TruthFormat,
        TruthSourceConfig,
    },
    results,
    stream_hub::{
        HubGroupInput, HubInstanceInput, HubSolverProfile, HubStreamInput, NtripAccountInput, StreamHub,
    },
};
use chrono::{Datelike, Duration as ChronoDuration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
};

pub const DEFAULT_MCP_PORT: u16 = 17420;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_AUDIT_ENTRIES: usize = 100;
const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
const SERVER_NAME: &str = "findu-mcp";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

fn default_true() -> bool {
    true
}

fn default_port() -> u16 {
    DEFAULT_MCP_PORT
}

fn generate_token() -> String {
    format!("fdu_{}{}", uuid::Uuid::new_v4().simple(), &uuid::Uuid::new_v4().simple().to_string()[..12])
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPermissions {
    #[serde(default = "default_true")]
    pub guide: bool,
    #[serde(default = "default_true")]
    pub stream_hub: bool,
    #[serde(default = "default_true")]
    pub downloads: bool,
    #[serde(default)]
    pub engine_control: bool,
}

impl Default for McpPermissions {
    fn default() -> Self {
        Self { guide: true, stream_hub: true, downloads: true, engine_control: false }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_true")]
    pub require_token: bool,
    #[serde(default = "generate_token")]
    pub token: String,
    #[serde(default)]
    pub permissions: McpPermissions,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_MCP_PORT,
            require_token: true,
            token: generate_token(),
            permissions: McpPermissions::default(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigPatch {
    pub enabled: Option<bool>,
    pub port: Option<u16>,
    pub require_token: Option<bool>,
    pub permissions: Option<McpPermissions>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAuditEntry {
    pub id: String,
    pub time: String,
    pub method: String,
    pub tool: Option<String>,
    pub summary: String,
    pub args_preview: String,
    pub ok: bool,
    pub duration_ms: u64,
    pub target_page: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    pub active_port: Option<u16>,
    pub endpoint: String,
    pub executable_path: String,
    pub last_error: Option<String>,
    pub active_calls: u32,
    pub total_calls: u64,
    pub config: McpConfig,
    pub recent_logs: Vec<McpAuditEntry>,
}

struct McpState {
    config: McpConfig,
    running: bool,
    active_port: Option<u16>,
    last_error: Option<String>,
    shutdown_tx: Option<watch::Sender<bool>>,
    recent_logs: VecDeque<McpAuditEntry>,
}

#[derive(Clone)]
pub struct McpServer {
    config_path: PathBuf,
    executable_path: String,
    state: Arc<Mutex<McpState>>,
    active_calls: Arc<AtomicU32>,
    total_calls: Arc<AtomicU64>,
    stream_hub: StreamHub,
    live_hub: LiveHub,
    products: Products,
    native_runtime: NativeRuntime,
    truth_store: ReferenceTruthStore,
    paths: RuntimePaths,
    app_handle: Arc<Mutex<Option<AppHandle>>>,
}

impl McpServer {
    pub fn new(
        root: PathBuf,
        stream_hub: StreamHub,
        live_hub: LiveHub,
        products: Products,
        native_runtime: NativeRuntime,
        paths: RuntimePaths,
    ) -> Self {
        let config_path = root.join("config/mcp.json");
        let config = load_or_init_config(&config_path);
        let executable_path = std::env::current_exe()
            .ok()
            .map(|p| crate::options::display_path(&p))
            .unwrap_or_else(|| "findyou.exe".into());
        Self {
            config_path,
            executable_path,
            state: Arc::new(Mutex::new(McpState {
                config,
                running: false,
                active_port: None,
                last_error: None,
                shutdown_tx: None,
                recent_logs: VecDeque::with_capacity(MAX_AUDIT_ENTRIES),
            })),
            active_calls: Arc::new(AtomicU32::new(0)),
            total_calls: Arc::new(AtomicU64::new(0)),
            stream_hub,
            live_hub,
            products,
            native_runtime,
            truth_store: ReferenceTruthStore::new(),
            paths,
            app_handle: Arc::new(Mutex::new(None)),
        }
    }

    pub fn with_truth_store(mut self, store: ReferenceTruthStore) -> Self {
        self.truth_store = store;
        self
    }

    pub fn attach_app(&self, handle: AppHandle) {
        *self.app_handle.lock().unwrap() = Some(handle);
    }

    /// Start the HTTP server if `config.enabled` is true (called during Tauri setup).
    pub fn start_if_enabled(&self) {
        let enabled = self.state.lock().unwrap().config.enabled;
        if enabled {
            let server = self.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = server.start_listener().await {
                    let mut st = server.state.lock().unwrap();
                    st.running = false;
                    st.active_port = None;
                    st.last_error = Some(err);
                }
            });
        }
    }

    pub fn stop(&self) {
        let mut st = self.state.lock().unwrap();
        if let Some(tx) = st.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        st.running = false;
        st.active_port = None;
    }

    pub fn status(&self) -> McpStatus {
        let st = self.state.lock().unwrap();
        let port = st.active_port.unwrap_or(st.config.port);
        McpStatus {
            running: st.running,
            active_port: st.active_port,
            endpoint: format!("http://127.0.0.1:{port}/mcp"),
            executable_path: self.executable_path.clone(),
            last_error: st.last_error.clone(),
            active_calls: self.active_calls.load(Ordering::Relaxed),
            total_calls: self.total_calls.load(Ordering::Relaxed),
            config: st.config.clone(),
            recent_logs: st.recent_logs.iter().cloned().collect(),
        }
    }

    pub fn clear_logs(&self) {
        self.state.lock().unwrap().recent_logs.clear();
    }

    pub async fn update_config(&self, patch: McpConfigPatch) -> Result<McpStatus, String> {
        let (need_restart, should_run) = {
            let mut st = self.state.lock().unwrap();
            let prev_enabled = st.config.enabled;
            let prev_port = st.config.port;
            if let Some(port) = patch.port {
                if port < 1024 {
                    return Err("端口须在 1024 ~ 65535 之间".into());
                }
                st.config.port = port;
            }
            if let Some(enabled) = patch.enabled {
                st.config.enabled = enabled;
            }
            if let Some(req_tok) = patch.require_token {
                st.config.require_token = req_tok;
            }
            if let Some(perms) = patch.permissions {
                st.config.permissions = perms;
            }
            if st.config.token.trim().is_empty() {
                st.config.token = generate_token();
            }
            save_config(&self.config_path, &st.config)?;
            st.last_error = None;
            let restart = (st.config.enabled && (!prev_enabled || !st.running))
                || (st.config.enabled && st.config.port != prev_port);
            (restart, st.config.enabled)
        };

        if !should_run {
            self.stop();
        } else if need_restart {
            self.stop();
            if let Err(err) = self.start_listener().await {
                let mut st = self.state.lock().unwrap();
                st.running = false;
                st.active_port = None;
                st.config.enabled = false;
                st.last_error = Some(err.clone());
                let _ = save_config(&self.config_path, &st.config);
                return Err(err);
            }
        }
        Ok(self.status())
    }

    pub fn regenerate_token(&self) -> Result<McpStatus, String> {
        {
            let mut st = self.state.lock().unwrap();
            st.config.token = generate_token();
            save_config(&self.config_path, &st.config)?;
        }
        Ok(self.status())
    }

    async fn start_listener(&self) -> Result<(), String> {
        let port = self.state.lock().unwrap().config.port;
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| format!("无法在 127.0.0.1:{port} 启动 MCP 服务（端口可能已被占用）：{e}"))?;
        let (tx, mut rx) = watch::channel(false);
        {
            let mut st = self.state.lock().unwrap();
            if let Some(old) = st.shutdown_tx.take() {
                let _ = old.send(true);
            }
            st.shutdown_tx = Some(tx);
            st.running = true;
            st.active_port = Some(port);
            st.last_error = None;
        }

        let server = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() || *rx.borrow() {
                            break;
                        }
                    }
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, _peer)) => {
                                let srv = server.clone();
                                tokio::spawn(async move {
                                    let _ = handle_http_connection(srv, stream).await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                        }
                    }
                }
            }
        });
        Ok(())
    }

    fn record_audit(&self, entry: McpAuditEntry) {
        {
            let mut st = self.state.lock().unwrap();
            st.recent_logs.push_front(entry.clone());
            while st.recent_logs.len() > MAX_AUDIT_ENTRIES {
                st.recent_logs.pop_back();
            }
        }
        if let Some(handle) = self.app_handle.lock().unwrap().clone() {
            let _ = handle.emit("mcp-activity", &entry);
        }
    }

    fn check_permission(&self, scope: &str) -> Result<(), String> {
        let perms = self.state.lock().unwrap().config.permissions.clone();
        let allowed = match scope {
            "guide" => perms.guide,
            "stream_hub" => perms.stream_hub,
            "downloads" => perms.downloads,
            "engine_control" => perms.engine_control,
            _ => false,
        };
        if allowed {
            Ok(())
        } else {
            let label = match scope {
                "guide" => "功能导览与只读查询",
                "stream_hub" => "流与站点批量配置",
                "downloads" => "数据与产品全速下载",
                "engine_control" => "实时分组启停控制",
                _ => scope,
            };
            Err(format!("FINDU MCP 权限「{label}」当前处于关闭状态，请在 FINDU 顶栏 MCP 浮窗中开启后再试。"))
        }
    }

    /// Handle a single JSON-RPC 2.0 payload (object or batch array).
    /// Returns `None` when every message in the payload was a notification (HTTP 202 Accepted).
    pub async fn handle_jsonrpc_value(&self, payload: Value) -> (Option<Value>, Option<String>) {
        if let Some(arr) = payload.as_array() {
            let mut responses = Vec::new();
            let mut session_id = None;
            for item in arr {
                let (resp, sid) = self.handle_single_rpc(item.clone()).await;
                if sid.is_some() {
                    session_id = sid;
                }
                if let Some(r) = resp {
                    responses.push(r);
                }
            }
            if responses.is_empty() {
                (None, session_id)
            } else {
                (Some(Value::Array(responses)), session_id)
            }
        } else {
            self.handle_single_rpc(payload).await
        }
    }

    async fn handle_single_rpc(&self, req: Value) -> (Option<Value>, Option<String>) {
        let id = req.get("id").cloned();
        let is_notification = id.is_none();
        let Some(method) = req.get("method").and_then(Value::as_str) else {
            if is_notification {
                return (None, None);
            }
            return (Some(rpc_error(id, -32600, "无效的 JSON-RPC 请求：缺少 method")), None);
        };
        let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => {
                let requested =
                    params.get("protocolVersion").and_then(Value::as_str).unwrap_or(MCP_PROTOCOL_VERSION);
                let negotiated = match requested {
                    "2024-11-05" | "2025-03-26" | "2025-06-18" => requested,
                    _ => MCP_PROTOCOL_VERSION,
                };
                let sid = format!("findu-{}", uuid::Uuid::new_v4().simple());
                let result = json!({
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false },
                        "prompts": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    },
                    "instructions": "FINDU GNSS 工作台本地 MCP 服务。优先使用 findu_help / MCP Resources 解答 FINDU 用法；使用 hub_batch_configure_group 一键批量配置 NTRIP 账号与多测站解算分组；使用 products_download_plan 一次组合下发多天多站观测、精密轨钟偏差与广播星历全速下载（支持公历日期、年积日 DOY 与 GPS 周）。"
                });
                (Some(rpc_ok(id, result)), Some(sid))
            }
            "notifications/initialized" | "notifications/cancelled" | "notifications/roots/list_changed" => {
                (None, None)
            }
            "ping" => (Some(rpc_ok(id, json!({}))), None),
            "tools/list" => (Some(rpc_ok(id, json!({ "tools": tool_definitions() }))), None),
            "resources/list" => (Some(rpc_ok(id, mcp_docs::list_resources())), None),
            "resources/read" => {
                let start = Instant::now();
                let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
                let res = self.check_permission("guide").and_then(|_| mcp_docs::read_resource(uri));
                let ok = res.is_ok();
                self.record_audit(McpAuditEntry {
                    id: uuid::Uuid::new_v4().to_string(),
                    time: Utc::now().to_rfc3339(),
                    method: "resources/read".into(),
                    tool: None,
                    summary: format!("读取导览文档 {uri}"),
                    args_preview: uri.to_string(),
                    ok,
                    duration_ms: start.elapsed().as_millis() as u64,
                    target_page: Some("intro".into()),
                });
                match res {
                    Ok(v) => (Some(rpc_ok(id, v)), None),
                    Err(e) => (Some(rpc_error(id, -32002, &e)), None),
                }
            }
            "prompts/list" => (Some(rpc_ok(id, prompt_definitions())), None),
            "prompts/get" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                match render_prompt(name, &args) {
                    Ok(v) => (Some(rpc_ok(id, v)), None),
                    Err(e) => (Some(rpc_error(id, -32602, &e)), None),
                }
            }
            "tools/call" => {
                let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let active_now = self.active_calls.fetch_add(1, Ordering::Relaxed) + 1;
                self.total_calls.fetch_add(1, Ordering::Relaxed);
                if let Some(handle) = self.app_handle.lock().unwrap().clone() {
                    let _ = handle.emit("mcp-busy", json!({ "activeCalls": active_now, "tool": tool_name }));
                }
                let start = Instant::now();
                let call_outcome = self.dispatch_tool(&tool_name, arguments.clone()).await;
                let elapsed_ms = start.elapsed().as_millis() as u64;
                let active_after = self.active_calls.fetch_sub(1, Ordering::Relaxed).saturating_sub(1);
                if let Some(handle) = self.app_handle.lock().unwrap().clone() {
                    let _ =
                        handle.emit("mcp-busy", json!({ "activeCalls": active_after, "tool": Value::Null }));
                }

                let args_preview = preview_redacted_args(&arguments);
                match call_outcome {
                    Ok(outcome) => {
                        self.record_audit(McpAuditEntry {
                            id: uuid::Uuid::new_v4().to_string(),
                            time: Utc::now().to_rfc3339(),
                            method: "tools/call".into(),
                            tool: Some(tool_name),
                            summary: outcome.summary,
                            args_preview,
                            ok: true,
                            duration_ms: elapsed_ms,
                            target_page: outcome.target_page,
                        });
                        let tool_res = json!({
                            "content": [{ "type": "text", "text": outcome.text }],
                            "isError": false
                        });
                        if is_notification {
                            (None, None)
                        } else {
                            (Some(rpc_ok(id, tool_res)), None)
                        }
                    }
                    Err(err_msg) => {
                        self.record_audit(McpAuditEntry {
                            id: uuid::Uuid::new_v4().to_string(),
                            time: Utc::now().to_rfc3339(),
                            method: "tools/call".into(),
                            tool: Some(tool_name.clone()),
                            summary: format!("调用失败：{err_msg}"),
                            args_preview,
                            ok: false,
                            duration_ms: elapsed_ms,
                            target_page: default_page_for_tool(&tool_name),
                        });
                        let tool_res = json!({
                            "content": [{ "type": "text", "text": err_msg }],
                            "isError": true
                        });
                        if is_notification {
                            (None, None)
                        } else {
                            (Some(rpc_ok(id, tool_res)), None)
                        }
                    }
                }
            }
            _ => {
                if is_notification {
                    (None, None)
                } else {
                    (Some(rpc_error(id, -32601, &format!("不支持的 MCP 方法：{method}"))), None)
                }
            }
        }
    }

    async fn dispatch_tool(&self, name: &str, args: Value) -> Result<ToolOutcome, String> {
        match name {
            "findu_help" => {
                self.check_permission("guide")?;
                self.tool_findu_help(args)
            }
            "hub_list_state" => {
                self.check_permission("guide")?;
                self.tool_hub_list_state(args)
            }
            "hub_diagnose" => {
                self.check_permission("guide")?;
                self.tool_hub_diagnose(args)
            }
            "hub_probe_sourcetable" => {
                self.check_permission("stream_hub")?;
                self.tool_hub_probe_sourcetable(args).await
            }
            "hub_upsert_account" => {
                self.check_permission("stream_hub")?;
                self.tool_hub_upsert_account(args)
            }
            "hub_batch_configure_group" => {
                self.check_permission("stream_hub")?;
                self.tool_hub_batch_configure_group(args)
            }
            "hub_control_group" => {
                self.check_permission("engine_control")?;
                self.tool_hub_control_group(args)
            }
            "products_search_stations" => {
                self.check_permission("guide")?;
                self.tool_products_search_stations(args).await
            }
            "products_probe_mirrors" => {
                self.check_permission("downloads")?;
                self.tool_products_probe_mirrors().await
            }
            "products_download_plan" => {
                self.check_permission("downloads")?;
                self.tool_products_download_plan(args)
            }
            "products_list_jobs" => {
                self.check_permission("guide")?;
                self.tool_products_list_jobs(args)
            }
            "products_cancel_job" => {
                self.check_permission("downloads")?;
                self.tool_products_cancel_job(args)
            }
            "products_build_batch_opts" => {
                self.check_permission("downloads")?;
                self.tool_products_build_batch_opts(args)
            }
            "products_compare_orbits" => {
                self.check_permission("downloads")?;
                self.tool_products_compare_orbits(args).await
            }
            "products_compare_biases" => {
                self.check_permission("downloads")?;
                self.tool_products_compare_biases(args).await
            }
            "products_convert_ssr" => {
                self.check_permission("downloads")?;
                self.tool_products_convert_ssr(args).await
            }
            "reference_truth_preview" => {
                self.check_permission("guide")?;
                self.tool_reference_truth_preview(args).await
            }
            "reference_truth_evaluate" => {
                self.check_permission("guide")?;
                self.tool_reference_truth_evaluate(args).await
            }
            "post_list_tasks" => {
                self.check_permission("guide")?;
                self.tool_post_list_tasks()
            }
            _ => Err(format!("未知工具：{name}")),
        }
    }

    fn tool_findu_help(&self, args: Value) -> Result<ToolOutcome, String> {
        let topic = args.get("topic").and_then(Value::as_str);
        let query = args.get("query").and_then(Value::as_str);
        let doc = mcp_docs::help_for_topic(topic, query);
        let engine = self.native_runtime.info().ok();
        let runtime_summary = json!({
            "appVersion": SERVER_VERSION,
            "engineAvailable": engine.as_ref().map(|e| e.available).unwrap_or(false),
            "engineVersion": engine.as_ref().map(|e| e.version.as_str()).unwrap_or(""),
            "workspaceRoot": self.paths.root,
            "downloadsDir": format!("{}\\downloads", self.paths.root),
            "postprocessDir": self.paths.postprocess,
        });
        let text = format!(
            "{doc}\n\n---\n\n## 当前本机运行环境\n```json\n{}\n```",
            serde_json::to_string_pretty(&runtime_summary).unwrap_or_default()
        );
        Ok(ToolOutcome {
            summary: format!("查询 FINDU 功能说明（{}）", topic.unwrap_or("all")),
            text,
            target_page: Some("intro".into()),
        })
    }

    fn tool_hub_list_state(&self, args: Value) -> Result<ToolOutcome, String> {
        let include_streams = args.get("includeStreams").and_then(Value::as_bool).unwrap_or(true);
        let include_instances = args.get("includeInstances").and_then(Value::as_bool).unwrap_or(true);
        let group_filter = args.get("groupFilter").and_then(Value::as_str).map(|s| s.to_ascii_lowercase());
        let snap = self.stream_hub.snapshot();

        let accounts: Vec<Value> = snap
            .accounts
            .iter()
            .map(|a| {
                json!({
                    "id": a.id,
                    "label": a.label,
                    "casterHost": a.caster_host,
                    "casterPort": a.caster_port,
                    "poolTag": a.pool_tag,
                    "user": a.user,
                    "hasPassword": a.has_password,
                    "maxStreams": a.max_streams,
                    "enabled": a.enabled,
                    "activeStreams": a.active_streams,
                    "lastError": a.last_error,
                })
            })
            .collect();

        let streams: Vec<Value> = if include_streams {
            snap.streams
                .iter()
                .take(200)
                .map(|s| {
                    json!({
                        "id": s.id,
                        "name": s.name,
                        "kind": s.kind,
                        "roles": s.roles,
                        "casterHost": s.caster_host,
                        "casterPort": s.caster_port,
                        "mountpoint": s.mountpoint,
                        "accountId": s.account_id,
                        "dataType": s.data_type,
                        "productType": s.product_type,
                        "stationCode": s.station_code,
                        "country": s.country,
                        "enabled": s.enabled,
                        "state": s.state,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };

        let groups: Vec<Value> = snap
            .groups
            .iter()
            .filter(|g| {
                group_filter
                    .as_ref()
                    .map(|f| g.name.to_ascii_lowercase().contains(f) || g.id.to_ascii_lowercase().contains(f))
                    .unwrap_or(true)
            })
            .map(|g| {
                let instances = if include_instances {
                    json!(g
                        .instances
                        .iter()
                        .take(150)
                        .map(|inst| {
                            json!({
                                "id": inst.id,
                                "station": inst.station,
                                "label": inst.label,
                                "obsStreamId": inst.obs_stream_id,
                                "enabled": inst.enabled,
                                "state": inst.state,
                                "solution": inst.solution,
                                "usedSats": inst.used_sats,
                                "obsSats": inst.obs_sats,
                            })
                        })
                        .collect::<Vec<_>>())
                } else {
                    Value::Null
                };
                let active_instances = g.instances.iter().filter(|i| i.state == "running").count();
                let fixed_instances =
                    g.instances.iter().filter(|i| matches!(i.solution.as_str(), "FIX" | "HOLD")).count();
                json!({
                    "id": g.id,
                    "name": g.name,
                    "color": g.color,
                    "state": g.state,
                    "defaultProductStreamId": g.default_product_stream_id,
                    "defaultEphStreamId": g.default_eph_stream_id,
                    "defaultBiasStreamId": g.default_bias_stream_id,
                    "defaultAtmoStreamId": g.default_atmo_stream_id,
                    "defaultBaseObsStreamId": g.default_base_obs_stream_id,
                    "defaultProfile": g.default_profile,
                    "instanceCount": g.instances.len(),
                    "activeInstances": active_instances,
                    "fixedInstances": fixed_instances,
                    "instances": instances,
                })
            })
            .collect();

        let payload = json!({
            "totals": snap.totals,
            "accountCount": accounts.len(),
            "streamCount": snap.streams.len(),
            "groupCount": snap.groups.len(),
            "accounts": accounts,
            "streams": streams,
            "groups": groups,
        });
        Ok(ToolOutcome {
            summary: format!(
                "查询流与站点状态（{} 账号 / {} 流 / {} 分组）",
                snap.accounts.len(),
                snap.streams.len(),
                snap.groups.len()
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("hub".into()),
        })
    }

    async fn tool_hub_probe_sourcetable(&self, args: Value) -> Result<ToolOutcome, String> {
        let mut caster_host =
            args.get("casterHost").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
        let mut caster_port = args.get("casterPort").and_then(Value::as_u64).map(|p| p as u16);
        let mut account_id = args
            .get("accountId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let account_label =
            args.get("accountLabel").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());

        if account_id.is_some() || account_label.is_some() {
            let snap = self.stream_hub.snapshot();
            if let Some(acc) = snap.accounts.iter().find(|a| {
                account_id.as_deref().is_some_and(|id| a.id == id)
                    || account_label.is_some_and(|lbl| a.label.eq_ignore_ascii_case(lbl))
            }) {
                account_id = Some(acc.id.clone());
                if caster_host.is_empty() {
                    caster_host = acc.caster_host.clone();
                }
                if caster_port.is_none() {
                    caster_port = Some(acc.caster_port);
                }
            }
        }
        let port = caster_port.unwrap_or(2101);
        if caster_host.is_empty() {
            return Err("请提供 casterHost（或指定已配置的 accountId / accountLabel）".into());
        }

        let res = self.stream_hub.fetch_sourcetable(&caster_host, port, account_id.as_deref()).await?;

        let query = args.get("query").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase());
        let kind_filter = args.get("kind").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase());
        let country_filter =
            args.get("country").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase());
        let system_filter = args.get("system").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase());
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 150) as usize;

        let total_mountpoints = res.mountpoints.len();
        let filtered: Vec<_> = res
            .mountpoints
            .into_iter()
            .filter(|m| {
                if let Some(ref k) = kind_filter {
                    if !k.is_empty() && !m.kinds.iter().any(|mk| mk.eq_ignore_ascii_case(k)) {
                        return false;
                    }
                }
                if let Some(ref c) = country_filter {
                    if !c.is_empty() && !m.country.to_ascii_uppercase().contains(c) {
                        return false;
                    }
                }
                if let Some(ref sys) = system_filter {
                    if !sys.is_empty() && !m.systems.to_ascii_uppercase().contains(sys) {
                        return false;
                    }
                }
                if let Some(ref q) = query {
                    if !q.is_empty() {
                        let hay = format!(
                            "{} {} {} {} {} {}",
                            m.mountpoint, m.identifier, m.network, m.country, m.systems, m.details
                        )
                        .to_ascii_lowercase();
                        if !hay.contains(q) {
                            return false;
                        }
                    }
                }
                true
            })
            .collect();

        let total_matched = filtered.len();
        let items: Vec<Value> = filtered
            .into_iter()
            .take(limit)
            .map(|m| {
                json!({
                    "mountpoint": m.mountpoint,
                    "identifier": m.identifier,
                    "kinds": m.kinds,
                    "format": m.format,
                    "systems": m.systems,
                    "network": m.network,
                    "country": m.country,
                    "latitude": m.latitude,
                    "longitude": m.longitude,
                    "nmea": m.nmea,
                    "bitrate": m.bitrate,
                })
            })
            .collect();

        let payload = json!({
            "casterHost": res.caster_host,
            "casterPort": res.caster_port,
            "usedAccountLabel": res.used_account_label,
            "totalMountpoints": total_mountpoints,
            "totalMatched": total_matched,
            "returned": items.len(),
            "mountpoints": items,
        });
        Ok(ToolOutcome {
            summary: format!("探查源表 {}:{}（命中 {total_matched}/{total_mountpoints}）", caster_host, port),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("hub".into()),
        })
    }

    fn tool_hub_upsert_account(&self, args: Value) -> Result<ToolOutcome, String> {
        let label = args
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("请提供账号名称 label")?
            .to_string();
        let caster_host = args
            .get("casterHost")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("请提供 casterHost")?
            .to_string();
        let caster_port = args.get("casterPort").and_then(Value::as_u64).unwrap_or(2101) as u16;
        let user = args.get("user").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let password =
            args.get("password").and_then(Value::as_str).map(str::to_string).filter(|s| !s.is_empty());
        let pool_tag = args.get("poolTag").and_then(Value::as_str).map(|s| s.trim().to_string());
        let max_streams = args.get("maxStreams").and_then(Value::as_u64).unwrap_or(32).clamp(1, 512) as u32;
        let enabled = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);

        // Idempotent match: reuse existing ID if id is provided OR exact label matches.
        let snap = self.stream_hub.snapshot();
        let resolved_id = args
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                snap.accounts.iter().find(|a| a.label.eq_ignore_ascii_case(&label)).map(|a| a.id.clone())
            });
        let existed = resolved_id.is_some();

        let id = self.stream_hub.upsert_account(NtripAccountInput {
            id: resolved_id,
            label: label.clone(),
            caster_host: caster_host.clone(),
            caster_port,
            pool_tag,
            user: user.clone(),
            password,
            max_streams,
            enabled,
        })?;

        let updated_snap = self.stream_hub.snapshot();
        let has_password =
            updated_snap.accounts.iter().find(|a| a.id == id).map(|a| a.has_password).unwrap_or(false);

        let payload = json!({
            "accountId": id,
            "action": if existed { "updated" } else { "created" },
            "label": label,
            "casterHost": caster_host,
            "casterPort": caster_port,
            "user": user,
            "hasPassword": has_password,
            "maxStreams": max_streams,
            "enabled": enabled,
            "note": "密码已通过本地安全存储加密，不会在日志或返回中明文显示"
        });
        Ok(ToolOutcome {
            summary: format!(
                "{}账号「{}」({}:{})",
                if existed { "更新" } else { "新增" },
                label,
                caster_host,
                caster_port
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("hub".into()),
        })
    }

    fn tool_hub_batch_configure_group(&self, args: Value) -> Result<ToolOutcome, String> {
        let group_name = args
            .get("groupName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("请提供分组名称 groupName")?
            .to_string();
        let dry_run = args.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
        let auto_start = args.get("autoStart").and_then(Value::as_bool).unwrap_or(false);
        if auto_start && !dry_run {
            self.check_permission("engine_control")?;
        }
        let enable_streams = args.get("enableStreams").and_then(Value::as_bool).unwrap_or(true);
        let replace_instances = args.get("replaceInstances").and_then(Value::as_bool).unwrap_or(false);

        let snap = self.stream_hub.snapshot();

        // Resolve default account if specified by id or label.
        let req_account_id =
            args.get("accountId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let req_account_label =
            args.get("accountLabel").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let resolved_account = snap.accounts.iter().find(|a| {
            req_account_id.is_some_and(|id| a.id == id)
                || req_account_label.is_some_and(|lbl| a.label.eq_ignore_ascii_case(lbl))
        });
        if (req_account_id.is_some() || req_account_label.is_some()) && resolved_account.is_none() {
            return Err(
                "未找到指定的 NTRIP 账号（请先用 hub_upsert_account 创建或用 hub_list_state 查看）".into()
            );
        }

        let default_host = args
            .get("casterHost")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| resolved_account.map(|a| a.caster_host.clone()))
            .unwrap_or_default();
        let default_port = args
            .get("casterPort")
            .and_then(Value::as_u64)
            .map(|p| p as u16)
            .or_else(|| resolved_account.map(|a| a.caster_port))
            .unwrap_or(2101);
        let default_account_id = resolved_account.map(|a| a.id.clone());

        // Resolve optional product/eph/bias/atmo/base streams spec.
        let product_caster_host = args
            .get("productCasterHost")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_host.clone());
        let product_caster_port =
            args.get("productCasterPort").and_then(Value::as_u64).map(|p| p as u16).unwrap_or(default_port);
        let product_account_id = args
            .get("productAccountId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                args.get("productAccountLabel")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .and_then(|lbl| snap.accounts.iter().find(|a| a.label.eq_ignore_ascii_case(lbl)))
                    .map(|a| a.id.clone())
            })
            .or_else(|| default_account_id.clone());

        // Parse station specs (accept strings OR objects).
        let raw_stations = args.get("stations").and_then(Value::as_array).cloned().unwrap_or_default();
        let catalog_lookup = self.build_station_catalog_lookup();

        struct ParsedStation {
            mountpoint: String,
            station_code: String,
            name: String,
            caster_host: String,
            caster_port: u16,
            account_id: Option<String>,
            country: Option<String>,
            latitude: Option<f64>,
            longitude: Option<f64>,
            reference_xyz: Option<[f64; 3]>,
            nmea: bool,
            enabled: bool,
        }

        let mut parsed_stations = Vec::new();
        for item in &raw_stations {
            let parsed = if let Some(mp) = item.as_str() {
                let mp = mp.trim().trim_start_matches('/').to_string();
                if mp.is_empty() {
                    continue;
                }
                let code = infer_station_code(&mp);
                let cat = catalog_lookup.get(&code.to_ascii_uppercase());
                ParsedStation {
                    mountpoint: mp.clone(),
                    station_code: code.clone(),
                    name: mp,
                    caster_host: default_host.clone(),
                    caster_port: default_port,
                    account_id: default_account_id.clone(),
                    country: cat.and_then(|c| c.country.clone()),
                    latitude: cat.and_then(|c| c.lat),
                    longitude: cat.and_then(|c| c.lon),
                    reference_xyz: cat.and_then(|c| c.xyz),
                    nmea: false,
                    enabled: true,
                }
            } else if let Some(obj) = item.as_object() {
                let mp = obj
                    .get("mountpoint")
                    .or_else(|| obj.get("station"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().trim_start_matches('/').to_string())
                    .unwrap_or_default();
                if mp.is_empty() {
                    continue;
                }
                let code = obj
                    .get("stationCode")
                    .or_else(|| obj.get("station"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_uppercase())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| infer_station_code(&mp));
                let cat = catalog_lookup.get(&code.to_ascii_uppercase());
                let host = obj
                    .get("casterHost")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| default_host.clone());
                let port =
                    obj.get("casterPort").and_then(Value::as_u64).map(|p| p as u16).unwrap_or(default_port);
                let acc_id = obj
                    .get("accountId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| default_account_id.clone());
                let ref_xyz = parse_xyz(obj.get("referenceXyz")).or_else(|| cat.and_then(|c| c.xyz));
                ParsedStation {
                    mountpoint: mp.clone(),
                    station_code: code.clone(),
                    name: obj
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or(mp),
                    caster_host: host,
                    caster_port: port,
                    account_id: acc_id,
                    country: obj
                        .get("country")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .or_else(|| cat.and_then(|c| c.country.clone())),
                    latitude: obj.get("latitude").and_then(Value::as_f64).or_else(|| cat.and_then(|c| c.lat)),
                    longitude: obj
                        .get("longitude")
                        .and_then(Value::as_f64)
                        .or_else(|| cat.and_then(|c| c.lon)),
                    reference_xyz: ref_xyz,
                    nmea: obj.get("nmea").and_then(Value::as_bool).unwrap_or(false),
                    enabled: obj.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                }
            } else {
                continue;
            };
            if parsed.caster_host.is_empty() {
                return Err(format!(
                    "测站 {} 缺少 casterHost（请在顶层传 casterHost / accountId / accountLabel，或在单个测站中指定）",
                    parsed.mountpoint
                ));
            }
            parsed_stations.push(parsed);
        }

        let eph_mp = args
            .get("ephMountpoint")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let product_mp = args
            .get("productMountpoint")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let bias_mp = args
            .get("biasMountpoint")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let atmo_mp = args
            .get("atmoMountpoint")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let base_mp = args
            .get("baseMountpoint")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').to_string())
            .filter(|s| !s.is_empty());

        if parsed_stations.is_empty()
            && eph_mp.is_none()
            && product_mp.is_none()
            && bias_mp.is_none()
            && atmo_mp.is_none()
            && base_mp.is_none()
        {
            return Err("请至少提供 stations 测站列表，或需要绑定的星历/产品挂载点".into());
        }

        let product_type = args
            .get("productType")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty());

        // Find existing group by id or exact name.
        let req_group_id =
            args.get("groupId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let existing_group = snap
            .groups
            .iter()
            .find(|g| req_group_id.is_some_and(|id| g.id == id) || g.name.eq_ignore_ascii_case(&group_name));

        let profile = parse_solver_profile(
            args.get("profile"),
            existing_group.map(|g| g.default_profile.clone()).unwrap_or_default(),
        );
        let color = args
            .get("color")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing_group.map(|g| g.color.clone()))
            .unwrap_or_else(|| "#58d8af".into());
        let worker_threads = args
            .get("workerThreads")
            .and_then(Value::as_u64)
            .map(|v| v.clamp(1, 16) as u32)
            .or_else(|| existing_group.map(|g| g.worker_threads))
            .unwrap_or(4);
        let storage_level = args
            .get("storageLevel")
            .and_then(Value::as_u64)
            .map(|v| (v as u8).min(2))
            .or_else(|| existing_group.map(|g| g.storage_level))
            .unwrap_or(1);
        let retention_days = args
            .get("retentionDays")
            .and_then(Value::as_u64)
            .map(|v| v.clamp(1, 90) as u32)
            .or_else(|| existing_group.map(|g| g.retention_days))
            .unwrap_or(3);

        // Dry run preview returns full plan without touching state.
        if dry_run {
            let existing_endpoints: HashSet<String> = snap
                .streams
                .iter()
                .map(|s| format!("{}:{}/{}", s.caster_host.to_ascii_lowercase(), s.caster_port, s.mountpoint))
                .collect();
            let station_preview: Vec<Value> = parsed_stations
                .iter()
                .map(|st| {
                    let key = format!(
                        "{}:{}/{}",
                        st.caster_host.to_ascii_lowercase(),
                        st.caster_port,
                        st.mountpoint
                    );
                    json!({
                        "mountpoint": st.mountpoint,
                        "stationCode": st.station_code,
                        "caster": format!("{}:{}", st.caster_host, st.caster_port),
                        "streamStatus": if existing_endpoints.contains(&key) { "reuse" } else { "create" },
                        "hasReferenceXyz": st.reference_xyz.is_some(),
                        "country": st.country,
                    })
                })
                .collect();
            let preview = json!({
                "dryRun": true,
                "groupAction": if existing_group.is_some() { "update" } else { "create" },
                "groupName": group_name,
                "existingGroupId": existing_group.map(|g| g.id.clone()),
                "profile": profile,
                "ephMountpoint": eph_mp,
                "productMountpoint": product_mp,
                "biasMountpoint": bias_mp,
                "atmoMountpoint": atmo_mp,
                "baseMountpoint": base_mp,
                "stationCount": station_preview.len(),
                "stations": station_preview,
                "autoStart": auto_start,
            });
            return Ok(ToolOutcome {
                summary: format!("预览测站分组「{group_name}」（{} 站）", parsed_stations.len()),
                text: serde_json::to_string_pretty(&preview).unwrap_or_default(),
                target_page: Some("hub".into()),
            });
        }

        // Helper to upsert an auxiliary stream (EPH / SSR / BIAS / ATMO / BASE).
        let existing_keys: HashSet<String> = snap
            .streams
            .iter()
            .map(|s| format!("{}:{}/{}", s.caster_host.to_ascii_lowercase(), s.caster_port, s.mountpoint))
            .collect();
        let mut created_streams = 0usize;
        let mut reused_streams = 0usize;

        let mut upsert_aux = |mp: Option<String>,
                              kind: &str,
                              data_type: &str,
                              prod_type: Option<String>,
                              host: &str,
                              port: u16,
                              acc_id: Option<String>|
         -> Result<Option<String>, String> {
            let Some(mountpoint) = mp else {
                return Ok(None);
            };
            if host.is_empty() {
                return Err(format!("挂载点 {mountpoint} 缺少 Caster 服务器地址"));
            }
            let key = format!("{}:{}/{}", host.to_ascii_lowercase(), port, mountpoint);
            if existing_keys.contains(&key) {
                reused_streams += 1;
            } else {
                created_streams += 1;
            }
            let sid = self.stream_hub.upsert_stream(HubStreamInput {
                id: None,
                name: mountpoint.clone(),
                kind: kind.into(),
                roles: vec![kind.into()],
                caster_host: host.into(),
                caster_port: port,
                mountpoint,
                account_id: acc_id.clone(),
                anonymous: Some(acc_id.is_none()),
                nmea: Some(false),
                details: None,
                format: None,
                data_type: data_type.into(),
                product_type: prod_type,
                request_mode: None,
                station_code: None,
                country: None,
                continent: None,
                latitude: None,
                longitude: None,
                record_raw: Some(false),
                enabled: enable_streams,
            })?;
            Ok(Some(sid))
        };

        let eph_stream_id = upsert_aux(
            eph_mp,
            "EPH",
            "RTCM3_EPH",
            None,
            &product_caster_host,
            product_caster_port,
            product_account_id.clone(),
        )?
        .or_else(|| existing_group.and_then(|g| g.default_eph_stream_id.clone()));

        let product_stream_id = upsert_aux(
            product_mp,
            "SSR",
            "RTCM3_SSR",
            product_type.clone(),
            &product_caster_host,
            product_caster_port,
            product_account_id.clone(),
        )?
        .or_else(|| existing_group.and_then(|g| g.default_product_stream_id.clone()));

        let bias_stream_id = upsert_aux(
            bias_mp,
            "BIAS",
            "RTCM3_OSB",
            product_type.clone(),
            &product_caster_host,
            product_caster_port,
            product_account_id.clone(),
        )?
        .or_else(|| existing_group.and_then(|g| g.default_bias_stream_id.clone()));

        let atmo_stream_id = upsert_aux(
            atmo_mp,
            "ATMO",
            "RTCM3_ATMO",
            product_type,
            &product_caster_host,
            product_caster_port,
            product_account_id,
        )?
        .or_else(|| existing_group.and_then(|g| g.default_atmo_stream_id.clone()));

        let base_obs_stream_id = upsert_aux(
            base_mp,
            "OBS",
            "RTCM3_OBS",
            None,
            &default_host,
            default_port,
            default_account_id.clone(),
        )?
        .or_else(|| existing_group.and_then(|g| g.default_base_obs_stream_id.clone()));

        // Upsert all rover OBS streams.
        let mut new_instances: Vec<HubInstanceInput> = Vec::new();
        let mut seen_obs_ids: HashSet<String> = HashSet::new();

        // Preserve existing instances unless replaceInstances=true.
        if !replace_instances {
            if let Some(grp) = existing_group {
                for inst in &grp.instances {
                    seen_obs_ids.insert(inst.obs_stream_id.clone());
                    new_instances.push(HubInstanceInput {
                        id: Some(inst.id.clone()),
                        station: inst.station.clone(),
                        label: inst.label.clone(),
                        obs_stream_id: inst.obs_stream_id.clone(),
                        base_obs_stream_id: inst.base_obs_stream_id.clone(),
                        product_stream_id: inst.product_stream_id.clone(),
                        bias_stream_id: inst.bias_stream_id.clone(),
                        atmo_stream_id: inst.atmo_stream_id.clone(),
                        profile_override: inst.profile_override.clone(),
                        reference_xyz: inst.reference_xyz,
                        base_xyz: inst.base_xyz,
                        latitude: inst.latitude,
                        longitude: inst.longitude,
                        country: Some(inst.country.clone()),
                        continent: Some(inst.continent.clone()),
                        storage_level_override: inst.storage_level_override,
                        enabled: inst.enabled,
                    });
                }
            }
        }

        let mut added_instances = 0usize;
        for st in &parsed_stations {
            let key = format!("{}:{}/{}", st.caster_host.to_ascii_lowercase(), st.caster_port, st.mountpoint);
            if existing_keys.contains(&key) {
                reused_streams += 1;
            } else {
                created_streams += 1;
            }
            let sid = self.stream_hub.upsert_stream(HubStreamInput {
                id: None,
                name: st.name.clone(),
                kind: "OBS".into(),
                roles: vec!["OBS".into()],
                caster_host: st.caster_host.clone(),
                caster_port: st.caster_port,
                mountpoint: st.mountpoint.clone(),
                account_id: st.account_id.clone(),
                anonymous: Some(st.account_id.is_none()),
                nmea: Some(st.nmea),
                details: None,
                format: None,
                data_type: "RTCM3_OBS".into(),
                product_type: None,
                request_mode: None,
                station_code: Some(st.station_code.clone()),
                country: st.country.clone(),
                continent: None,
                latitude: st.latitude,
                longitude: st.longitude,
                record_raw: Some(false),
                enabled: enable_streams,
            })?;

            if seen_obs_ids.insert(sid.clone()) {
                let mode_label = if profile.mode == "PPP" && profile.effective_ar_mode() != "0" {
                    "PPP-AR"
                } else {
                    profile.mode.as_str()
                };
                new_instances.push(HubInstanceInput {
                    id: None,
                    station: st.station_code.clone(),
                    label: format!("{} · {}", st.station_code, mode_label),
                    obs_stream_id: sid,
                    base_obs_stream_id: None,
                    product_stream_id: None,
                    bias_stream_id: None,
                    atmo_stream_id: None,
                    profile_override: None,
                    reference_xyz: st.reference_xyz,
                    base_xyz: None,
                    latitude: st.latitude,
                    longitude: st.longitude,
                    country: st.country.clone(),
                    continent: None,
                    storage_level_override: None,
                    enabled: st.enabled,
                });
                added_instances += 1;
            }
        }

        let total_instances = new_instances.len();
        let group_id = self.stream_hub.save_group_and_reload(
            HubGroupInput {
                id: existing_group.map(|g| g.id.clone()),
                name: group_name.clone(),
                color,
                default_product_stream_id: product_stream_id.clone(),
                default_bias_stream_id: bias_stream_id.clone(),
                default_atmo_stream_id: atmo_stream_id.clone(),
                default_eph_stream_id: eph_stream_id.clone(),
                default_base_obs_stream_id: base_obs_stream_id.clone(),
                default_profile: profile.clone(),
                storage_level,
                retention_days,
                worker_threads,
                instances: new_instances,
            },
            &self.live_hub,
        )?;

        let mut started = false;
        let mut warnings = Vec::new();
        if auto_start {
            match self.stream_hub.start_group(&group_id, &self.live_hub) {
                Ok(()) => started = true,
                Err(e) => warnings.push(format!("分组已保存，但自动启动失败：{e}")),
            }
        }

        let payload = json!({
            "groupId": group_id,
            "groupName": group_name,
            "groupAction": if existing_group.is_some() { "updated" } else { "created" },
            "createdStreams": created_streams,
            "reusedStreams": reused_streams,
            "addedInstances": added_instances,
            "totalInstances": total_instances,
            "defaultEphStreamId": eph_stream_id,
            "defaultProductStreamId": product_stream_id,
            "defaultBiasStreamId": bias_stream_id,
            "defaultAtmoStreamId": atmo_stream_id,
            "defaultBaseObsStreamId": base_obs_stream_id,
            "profile": profile,
            "started": started,
            "warnings": warnings,
        });
        Ok(ToolOutcome {
            summary: format!(
                "{}分组「{group_name}」（新增 {added_instances} 站，共 {total_instances} 站）",
                if existing_group.is_some() { "更新" } else { "创建" }
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("hub".into()),
        })
    }

    fn tool_hub_control_group(&self, args: Value) -> Result<ToolOutcome, String> {
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let gid = args.get("groupId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        let gname = args.get("groupName").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());

        let snap = self.stream_hub.snapshot();
        let group = snap
            .groups
            .iter()
            .find(|g| {
                gid.is_some_and(|id| g.id == id) || gname.is_some_and(|n| g.name.eq_ignore_ascii_case(n))
            })
            .ok_or("未找到指定分组（请传有效的 groupId 或 groupName）")?;

        match action.as_str() {
            "start" => {
                self.stream_hub.start_group(&group.id, &self.live_hub)?;
                Ok(ToolOutcome {
                    summary: format!("已启动实时分组「{}」", group.name),
                    text: serde_json::to_string_pretty(&json!({
                        "groupId": group.id,
                        "groupName": group.name,
                        "action": "start",
                        "ok": true
                    }))
                    .unwrap_or_default(),
                    target_page: Some("hub".into()),
                })
            }
            "stop" => {
                self.stream_hub.stop_group(&group.id, &self.live_hub)?;
                Ok(ToolOutcome {
                    summary: format!("已停止实时分组「{}」", group.name),
                    text: serde_json::to_string_pretty(&json!({
                        "groupId": group.id,
                        "groupName": group.name,
                        "action": "stop",
                        "ok": true
                    }))
                    .unwrap_or_default(),
                    target_page: Some("hub".into()),
                })
            }
            _ => Err("action 必须为 start 或 stop".into()),
        }
    }

    async fn tool_products_search_stations(&self, args: Value) -> Result<ToolOutcome, String> {
        let refresh = args.get("refresh").and_then(Value::as_bool).unwrap_or(false);
        let catalog = if refresh {
            let p = self.products.clone();
            tokio::task::spawn_blocking(move || p.run_helper(&["refresh-stations"], 40))
                .await
                .map_err(|e| e.to_string())??
        } else {
            self.products.station_catalog()?
        };

        let query = args.get("query").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase());
        let country = args.get("country").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase());
        let continent = args.get("continent").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase());
        let system = args.get("system").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase());
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 200) as usize;

        let all = catalog["stations"].as_array().cloned().unwrap_or_default();
        let total = all.len();
        let matched: Vec<Value> = all
            .into_iter()
            .filter(|st| {
                if let Some(ref c) = country {
                    if !c.is_empty() {
                        let c1 = st["country"].as_str().unwrap_or("").to_ascii_lowercase();
                        let c2 = st["countryName"].as_str().unwrap_or("").to_ascii_lowercase();
                        if !c1.contains(c) && !c2.contains(c) {
                            return false;
                        }
                    }
                }
                if let Some(ref ct) = continent {
                    if !ct.is_empty() {
                        let a1 = st["continent"].as_str().unwrap_or("").to_ascii_lowercase();
                        let a2 = st["continentName"].as_str().unwrap_or("").to_ascii_lowercase();
                        if !a1.contains(ct) && !a2.contains(ct) {
                            return false;
                        }
                    }
                }
                if let Some(ref sys) = system {
                    if !sys.is_empty() {
                        let has_sys = st["systems"].as_array().is_some_and(|arr| {
                            arr.iter().any(|v| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case(sys)))
                        });
                        if !has_sys {
                            return false;
                        }
                    }
                }
                if let Some(ref q) = query {
                    if !q.is_empty() {
                        let hay = format!(
                            "{} {} {} {} {} {} {}",
                            st["id"].as_str().unwrap_or(""),
                            st["code"].as_str().unwrap_or(""),
                            st["country"].as_str().unwrap_or(""),
                            st["countryName"].as_str().unwrap_or(""),
                            st["continent"].as_str().unwrap_or(""),
                            st["continentName"].as_str().unwrap_or(""),
                            st["receiver"].as_str().unwrap_or(""),
                        )
                        .to_ascii_lowercase();
                        if !hay.contains(q) {
                            return false;
                        }
                    }
                }
                true
            })
            .collect();

        let matched_count = matched.len();
        let returned: Vec<Value> = matched
            .into_iter()
            .take(limit)
            .map(|st| {
                json!({
                    "code": st["code"],
                    "id": st["id"],
                    "country": st["country"],
                    "countryName": st["countryName"],
                    "continent": st["continentName"],
                    "lat": st["lat"],
                    "lon": st["lon"],
                    "systems": st["systems"],
                    "receiver": st["receiver"],
                })
            })
            .collect();

        let payload = json!({
            "updatedAt": catalog["updatedAt"],
            "totalCatalog": total,
            "totalMatched": matched_count,
            "returned": returned.len(),
            "stations": returned,
        });
        Ok(ToolOutcome {
            summary: format!("检索 IGS 测站目录（命中 {matched_count}/{total}）"),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    async fn tool_products_probe_mirrors(&self) -> Result<ToolOutcome, String> {
        let p = self.products.clone();
        let result = tokio::task::spawn_blocking(move || p.run_helper(&["probe-mirrors"], 35))
            .await
            .map_err(|e| e.to_string())??;
        Ok(ToolOutcome {
            summary: "完成产品下载镜像测速".into(),
            text: serde_json::to_string_pretty(&result).unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    fn tool_products_download_plan(&self, args: Value) -> Result<ToolOutcome, String> {
        let dry_run = args.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
        let workers = args.get("workers").and_then(Value::as_u64).unwrap_or(8).clamp(1, 8) as usize;
        let timeout = args.get("timeout").and_then(Value::as_u64).unwrap_or(60).clamp(5, 300);
        let attempts = args.get("attempts").and_then(Value::as_u64).unwrap_or(3).clamp(1, 4) as usize;
        let switch_source = args.get("switchSource").and_then(Value::as_bool).unwrap_or(true);
        let download_antenna = args.get("downloadAntenna").and_then(Value::as_bool).unwrap_or(true);
        let offline = args.get("offline").and_then(Value::as_bool).unwrap_or(false);
        let output_root = args.get("outputRoot").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let local_root = args.get("localRoot").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let antenna_path = args.get("antennaPath").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let grade = args
            .get("grade")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "best".into());
        let mode = args
            .get("mode")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ar".into());
        let motion = args
            .get("motion")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "static".into());

        // Single local observation prepare mode.
        if let Some(obs_file) =
            args.get("observationFile").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
        {
            let centers = parse_upper_string_list(args.get("centers"), &["WHU"]);
            let obs_date =
                args.get("observationDate").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let req = products::Request {
                job_kind: "prepare".into(),
                observation: obs_file.into(),
                observation_date: obs_date,
                start_date: String::new(),
                end_date: String::new(),
                centers: centers.clone(),
                grade: grade.clone(),
                mode: mode.clone(),
                motion: motion.clone(),
                product_types: Vec::new(),
                stations: Vec::new(),
                obs_rate: "30s".into(),
                prepare_post: true,
                output_root,
                download_antenna,
                antenna_path,
                local_root,
                switch_source,
                offline,
                workers,
                timeout,
                attempts,
            };
            if dry_run {
                return Ok(ToolOutcome {
                    summary: format!("预览单观测配齐下载：{obs_file}"),
                    text: serde_json::to_string_pretty(&json!({
                        "dryRun": true,
                        "jobs": [{ "jobKind": "prepare", "observation": obs_file, "centers": centers, "grade": grade, "mode": mode, "motion": motion, "workers": workers }]
                    }))
                    .unwrap_or_default(),
                    target_page: Some("config".into()),
                });
            }
            let id = self.products.start(req)?;
            let dir = self.products.directory(&id).ok().map(|p| crate::options::display_path(&p));
            return Ok(ToolOutcome {
                summary: format!("已启动单观测自动配齐下载（{workers} 线程）"),
                text: serde_json::to_string_pretty(&json!({
                    "dryRun": false,
                    "jobs": [{ "id": id, "jobKind": "prepare", "directory": dir, "workers": workers }]
                }))
                .unwrap_or_default(),
                target_page: Some("config".into()),
            });
        }

        // Multi-day batch mode: resolve date range from YYYY-MM-DD, DOY, or GPS Week!
        let dates = resolve_date_range(&args)?;
        let stations = parse_upper_string_list(args.get("stations"), &[]);
        let obs_rate = args
            .get("obsRate")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "30s".into());
        let prepare_post = args.get("preparePost").and_then(Value::as_bool).unwrap_or(false);

        let mut product_types = parse_lower_string_list(args.get("productTypes"));
        // Also support shorthand boolean `includeBroadcastNav` / `includePreciseProducts`.
        if args.get("includeBroadcastNav").and_then(Value::as_bool).unwrap_or(false)
            && !product_types.iter().any(|t| t == "nav")
        {
            product_types.push("nav".into());
        }
        if args.get("includePreciseProducts").and_then(Value::as_bool).unwrap_or(false) {
            for t in ["sp3", "clk", "bia", "erp"] {
                if !product_types.iter().any(|x| x == t) {
                    product_types.push(t.into());
                }
            }
        }

        if stations.is_empty() && product_types.is_empty() {
            return Err(
                "请至少指定 stations（批量下载测站观测）或 productTypes（如 [\"sp3\",\"clk\",\"bia\",\"nav\",\"erp\"] 批量下载产品/星历）"
                    .into(),
            );
        }

        let centers_all = parse_upper_string_list(args.get("centers"), &["WHU"]);
        let obs_centers: Vec<String> =
            centers_all.iter().filter(|c| ["WHU", "COD", "GFZ"].contains(&c.as_str())).cloned().collect();
        let obs_centers = if obs_centers.is_empty() { vec!["WHU".into()] } else { obs_centers };

        let mut planned_requests: Vec<products::Request> = Vec::new();
        if !stations.is_empty() {
            planned_requests.push(products::Request {
                job_kind: "batch_observations".into(),
                observation: String::new(),
                observation_date: String::new(),
                start_date: dates.start_date.clone(),
                end_date: dates.end_date.clone(),
                centers: obs_centers.clone(),
                grade: grade.clone(),
                mode: mode.clone(),
                motion: motion.clone(),
                product_types: Vec::new(),
                stations: stations.clone(),
                obs_rate: obs_rate.clone(),
                prepare_post,
                output_root: output_root.clone(),
                download_antenna,
                antenna_path: antenna_path.clone(),
                local_root: local_root.clone(),
                switch_source,
                offline,
                workers,
                timeout,
                attempts,
            });
        }

        // Avoid downloading the exact same WHU/COD/GFZ products twice when `preparePost=true` already fetches them.
        let extra_product_centers: Vec<String> = if !stations.is_empty() && prepare_post {
            centers_all.iter().filter(|c| !obs_centers.contains(c)).cloned().collect()
        } else {
            centers_all.clone()
        };
        if !product_types.is_empty() && !extra_product_centers.is_empty() {
            planned_requests.push(products::Request {
                job_kind: "batch_products".into(),
                observation: String::new(),
                observation_date: String::new(),
                start_date: dates.start_date.clone(),
                end_date: dates.end_date.clone(),
                centers: extra_product_centers,
                grade: grade.clone(),
                mode: mode.clone(),
                motion: motion.clone(),
                product_types: product_types.clone(),
                stations: Vec::new(),
                obs_rate: obs_rate.clone(),
                prepare_post: false,
                output_root,
                download_antenna,
                antenna_path,
                local_root,
                switch_source,
                offline,
                workers,
                timeout,
                attempts,
            });
        }

        if dry_run {
            let preview_jobs: Vec<Value> = planned_requests
                .iter()
                .map(|r| {
                    json!({
                        "jobKind": r.job_kind,
                        "startDate": r.start_date,
                        "endDate": r.end_date,
                        "stations": r.stations,
                        "obsRate": r.obs_rate,
                        "preparePost": r.prepare_post,
                        "centers": r.centers,
                        "grade": r.grade,
                        "productTypes": r.product_types,
                        "workers": r.workers,
                        "switchSource": r.switch_source,
                    })
                })
                .collect();
            return Ok(ToolOutcome {
                summary: format!(
                    "预览多天下载计划：{} ~ {}（{} 天，{} 个并行任务）",
                    dates.start_date,
                    dates.end_date,
                    dates.days,
                    preview_jobs.len()
                ),
                text: serde_json::to_string_pretty(&json!({
                    "dryRun": true,
                    "resolvedDates": dates,
                    "jobs": preview_jobs,
                }))
                .unwrap_or_default(),
                target_page: Some("config".into()),
            });
        }

        let mut started_jobs = Vec::new();
        for req in planned_requests {
            let kind = req.job_kind.clone();
            let id = self.products.start(req)?;
            let dir = self.products.directory(&id).ok().map(|p| crate::options::display_path(&p));
            started_jobs.push(json!({
                "id": id,
                "jobKind": kind,
                "directory": dir,
                "workers": workers,
                "switchSource": switch_source,
            }));
        }

        let desc_parts: Vec<String> = [
            (!stations.is_empty()).then(|| format!("{}站观测({})", stations.len(), obs_rate)),
            (!product_types.is_empty())
                .then(|| format!("{}({})", centers_all.join("/"), product_types.join(","))),
        ]
        .into_iter()
        .flatten()
        .collect();

        Ok(ToolOutcome {
            summary: format!(
                "已火力全开启动下载：{}~{}（{}天 · {} · {}线程）",
                dates.start_date,
                dates.end_date,
                dates.days,
                desc_parts.join(" + "),
                workers
            ),
            text: serde_json::to_string_pretty(&json!({
                "dryRun": false,
                "resolvedDates": dates,
                "jobs": started_jobs,
                "tip": "可调用 products_list_jobs 实时查询下载进度与输出目录"
            }))
            .unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    fn tool_products_list_jobs(&self, args: Value) -> Result<ToolOutcome, String> {
        let status_filter = args
            .get("statusFilter")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "all".into());
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as usize;
        let snap = self.products.snapshot();
        let all = snap.as_array().cloned().unwrap_or_default();

        let filtered: Vec<Value> = all
            .into_iter()
            .filter(|item| {
                let st = item["job"]["status"].as_str().unwrap_or("");
                match status_filter.as_str() {
                    "active" => matches!(st, "queued" | "running"),
                    "failed" => matches!(st, "failed" | "interrupted"),
                    "succeeded" | "done" => matches!(st, "succeeded" | "ready" | "partial"),
                    _ => true,
                }
            })
            .take(limit)
            .map(|item| {
                let job = &item["job"];
                let progress = &item["progress"];
                let manifest = &item["manifest"];
                json!({
                    "id": job["id"],
                    "name": job["name"],
                    "jobKind": job["request"]["jobKind"],
                    "status": job["status"],
                    "createdAt": job["createdAt"],
                    "directory": job["directory"],
                    "error": job["error"],
                    "progress": progress,
                    "manifest": if manifest.is_null() {
                        Value::Null
                    } else {
                        json!({
                            "ready": manifest["ready"],
                            "archiveRoot": manifest["archiveRoot"],
                            "obsRoot": manifest["obsRoot"],
                            "sharedProductsRoot": manifest["sharedProductsRoot"],
                            "optsRoot": manifest["optsRoot"],
                            "counts": manifest["counts"],
                            "warnings": manifest["warnings"],
                        })
                    }
                })
            })
            .collect();

        Ok(ToolOutcome {
            summary: format!("查询下载任务队列（返回 {} 项）", filtered.len()),
            text: serde_json::to_string_pretty(&json!({
                "count": filtered.len(),
                "jobs": filtered,
            }))
            .unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    fn tool_products_cancel_job(&self, args: Value) -> Result<ToolOutcome, String> {
        let job_id = args
            .get("jobId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("请提供 jobId")?;
        self.products.cancel(job_id)?;
        Ok(ToolOutcome {
            summary: format!("已取消下载任务 {job_id}"),
            text: serde_json::to_string_pretty(&json!({ "jobId": job_id, "cancelled": true }))
                .unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    fn tool_products_build_batch_opts(&self, args: Value) -> Result<ToolOutcome, String> {
        let job_id = args
            .get("jobId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("请提供已完成批量观测下载任务的 jobId")?;
        let centers = parse_upper_string_list(args.get("centers"), &["WHU"]);
        let grade = args.get("grade").and_then(Value::as_str).unwrap_or("best").trim().to_ascii_lowercase();
        let mode = args.get("mode").and_then(Value::as_str).unwrap_or("ar").trim().to_ascii_lowercase();
        let motion =
            args.get("motion").and_then(Value::as_str).unwrap_or("static").trim().to_ascii_lowercase();
        let res = self.products.build_opts(job_id, centers, grade, mode, motion)?;
        Ok(ToolOutcome {
            summary: format!("已为下载任务 {job_id} 批量生成 OPT"),
            text: serde_json::to_string_pretty(&res).unwrap_or_default(),
            target_page: Some("config".into()),
        })
    }

    fn tool_hub_diagnose(&self, args: Value) -> Result<ToolOutcome, String> {
        let group_filter = args.get("groupFilter").and_then(Value::as_str).map(|s| s.to_ascii_lowercase());
        let snap = self.stream_hub.snapshot();

        let bad_accounts: Vec<Value> = snap
            .accounts
            .iter()
            .filter(|a| {
                a.auth_failures > 0
                    || a.last_error.is_some()
                    || (a.enabled && !a.has_password && !a.user.is_empty())
            })
            .map(|a| {
                json!({
                    "id": a.id,
                    "label": a.label,
                    "caster": format!("{}:{}", a.caster_host, a.caster_port),
                    "authFailures": a.auth_failures,
                    "hasPassword": a.has_password,
                    "lastError": a.last_error,
                })
            })
            .collect();

        let bad_streams: Vec<Value> = snap
            .streams
            .iter()
            .filter(|s| s.enabled && !matches!(s.state.as_str(), "connected" | "running"))
            .take(80)
            .map(|s| {
                json!({
                    "id": s.id,
                    "mountpoint": s.mountpoint,
                    "kind": s.kind,
                    "caster": format!("{}:{}", s.caster_host, s.caster_port),
                    "state": s.state,
                    "bps": s.bps,
                    "reconnects": s.reconnects,
                    "lastError": s.last_error,
                })
            })
            .collect();

        let mut bad_instances = Vec::new();
        let mut running_instances = 0usize;
        for g in &snap.groups {
            if let Some(ref f) = group_filter {
                if !g.name.to_ascii_lowercase().contains(f) && !g.id.to_ascii_lowercase().contains(f) {
                    continue;
                }
            }
            for inst in &g.instances {
                if !inst.enabled {
                    continue;
                }
                if inst.state == "running" {
                    running_instances += 1;
                }
                let is_unfixed = inst.state == "running"
                    && inst.epochs > 30
                    && !matches!(inst.solution.as_str(), "FIX" | "HOLD")
                    && inst.effective_mode != "SPP";
                let low_sats = inst.state == "running" && inst.used_sats > 0 && inst.used_sats < 6;
                let waiting = inst.wait_reason.is_some();
                if inst.state != "running" || is_unfixed || low_sats || waiting {
                    bad_instances.push(json!({
                        "group": g.name,
                        "station": inst.station,
                        "mode": inst.effective_mode,
                        "state": inst.state,
                        "solution": inst.solution,
                        "epochs": inst.epochs,
                        "usedSats": inst.used_sats,
                        "ratio": inst.ratio,
                        "waitReason": inst.wait_reason,
                    }));
                }
            }
        }
        bad_instances.truncate(80);

        let payload = json!({
            "totals": snap.totals,
            "runningInstances": running_instances,
            "accountIssues": bad_accounts,
            "streamIssues": bad_streams,
            "instanceIssues": bad_instances,
        });
        Ok(ToolOutcome {
            summary: format!(
                "实时集群巡检：{} 账号异常 / {} 断流 / {} 实例告警",
                bad_accounts.len(),
                bad_streams.len(),
                bad_instances.len()
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("hub".into()),
        })
    }

    async fn tool_products_compare_orbits(&self, args: Value) -> Result<ToolOutcome, String> {
        let req: product_compare::CompareRequest =
            serde_json::from_value(args).map_err(|e| format!("轨道/钟差对比参数无效：{e}"))?;
        let outcome = tokio::task::spawn_blocking(move || product_compare::run(req))
            .await
            .map_err(|e| e.to_string())??;

        let compact_results: Vec<Value> = outcome
            .results
            .iter()
            .map(|r| {
                let bds_classes: Vec<Value> = ["GEO", "IGSO", "MEO"]
                    .into_iter()
                    .filter_map(|cls| {
                        let members: Vec<_> = r
                            .satellites
                            .iter()
                            .filter(|s| {
                                s.system == "C" && r.orbit_classes.get(&s.sat).map(String::as_str) == Some(cls)
                            })
                            .collect();
                        if members.is_empty() {
                            return None;
                        }
                        let mut d3s: Vec<f64> = members.iter().map(|s| s.d3.rms).collect();
                        d3s.sort_by(|a, b| a.partial_cmp(b).unwrap());
                        let mut clks: Vec<f64> =
                            members.iter().filter(|s| s.clock.n > 10).map(|s| s.clock.std).collect();
                        clks.sort_by(|a, b| a.partial_cmp(b).unwrap());
                        let mut sisres: Vec<f64> = members.iter().filter_map(|s| s.sisre).collect();
                        sisres.sort_by(|a, b| a.partial_cmp(b).unwrap());
                        Some(json!({
                            "class": cls,
                            "sats": members.len(),
                            "d3MedianCm": (d3s[d3s.len() / 2] * 100.0 * 100.0).round() / 100.0,
                            "clockStdMedianCm": (!clks.is_empty()).then(|| (clks[clks.len() / 2] * 100.0 * 100.0).round() / 100.0),
                            "sisreMedianCm": (!sisres.is_empty()).then(|| (sisres[sisres.len() / 2] * 100.0 * 100.0).round() / 100.0),
                        }))
                    })
                    .collect();
                let outliers: Vec<Value> = r
                    .satellites
                    .iter()
                    .filter(|s| s.outlier || s.clock_jumps > 0)
                    .take(20)
                    .map(|s| {
                        json!({
                            "sat": s.sat,
                            "d3RmsCm": (s.d3.rms * 100.0 * 100.0).round() / 100.0,
                            "clockStdCm": (s.clock.n > 0).then(|| (s.clock.std * 100.0 * 100.0).round() / 100.0),
                            "clockJumps": s.clock_jumps,
                            "outlier": s.outlier,
                        })
                    })
                    .collect();
                json!({
                    "name": r.name,
                    "clockOnly": r.clock_only,
                    "commonSamples": r.common_samples,
                    "timeSystem": r.time_system,
                    "stepSeconds": r.step_seconds,
                    "epochCount": r.epochs.len(),
                    "satCount": r.satellites.len(),
                    "orbitDecision": r.orbit_decision,
                    "systems": r.systems,
                    "bdsOrbitClasses": bds_classes,
                    "outliers": outliers,
                    "hints": r.hints.iter().take(12).collect::<Vec<_>>(),
                    "testOnly": r.test_only,
                    "referenceOnly": r.reference_only,
                })
            })
            .collect();

        let payload = json!({
            "results": compact_results,
            "failures": outcome.failures,
        });
        Ok(ToolOutcome {
            summary: format!(
                "完成轨道/钟差产品对比（成功 {} 组，失败 {} 组）",
                outcome.results.len(),
                outcome.failures.len()
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("compare".into()),
        })
    }

    async fn tool_products_compare_biases(&self, args: Value) -> Result<ToolOutcome, String> {
        let req: bias_compare::BiasRequest =
            serde_json::from_value(args).map_err(|e| format!("偏差对比参数无效：{e}"))?;
        let outcome = tokio::task::spawn_blocking(move || bias_compare::run(req))
            .await
            .map_err(|e| e.to_string())??;

        let compact_results: Vec<Value> = outcome
            .results
            .iter()
            .map(|r| {
                let rows: Vec<Value> = r
                    .rows
                    .iter()
                    .map(|row| {
                        json!({
                            "system": row.system,
                            "signal": row.signal,
                            "kind": row.kind,
                            "unit": row.unit,
                            "sats": row.sats,
                            "totalRms": (row.total_rms * 10000.0).round() / 10000.0,
                            "temporalStd": (row.temporal_std * 10000.0).round() / 10000.0,
                            "epochWithin": row.epoch_within,
                            "outliers": row.outliers,
                        })
                    })
                    .collect();
                json!({
                    "name": r.name,
                    "timeSystem": r.time_system,
                    "sign": r.sign,
                    "rows": rows,
                    "hints": r.hints.iter().take(12).collect::<Vec<_>>(),
                    "testOnly": r.test_only,
                    "referenceOnly": r.reference_only,
                })
            })
            .collect();

        let payload = json!({
            "results": compact_results,
            "failures": outcome.failures,
        });
        Ok(ToolOutcome {
            summary: format!(
                "完成 OSB 偏差产品对比（成功 {} 组，失败 {} 组）",
                outcome.results.len(),
                outcome.failures.len()
            ),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("compare".into()),
        })
    }

    async fn tool_products_convert_ssr(&self, args: Value) -> Result<ToolOutcome, String> {
        let req: product_convert::ConvertRequest =
            serde_json::from_value(args).map_err(|e| format!("SSR 转换参数无效：{e}"))?;
        let engine_dir = self.native_runtime.engine_dir.clone();
        let root = PathBuf::from(&self.paths.root);
        let result = tokio::task::spawn_blocking(move || product_convert::convert(&engine_dir, &root, &req))
            .await
            .map_err(|e| e.to_string())??;
        Ok(ToolOutcome {
            summary: format!("已完成实时改正流转标准产品（输出至 {}）", result.directory),
            text: serde_json::to_string_pretty(&result).unwrap_or_default(),
            target_page: Some("compare".into()),
        })
    }

    fn build_station_catalog_lookup(&self) -> HashMap<String, CatalogStationMeta> {
        let mut map = HashMap::new();
        let Ok(val) = self.products.station_catalog() else {
            return map;
        };
        if let Some(arr) = val["stations"].as_array() {
            for st in arr {
                let Some(code) = st["code"].as_str() else {
                    continue;
                };
                map.insert(
                    code.to_ascii_uppercase(),
                    CatalogStationMeta {
                        country: st["country"].as_str().map(str::to_string),
                        lat: st["lat"].as_f64(),
                        lon: st["lon"].as_f64(),
                        xyz: parse_xyz(st.get("xyz")),
                    },
                );
            }
        }
        map
    }

    async fn tool_reference_truth_preview(&self, args: Value) -> Result<ToolOutcome, String> {
        let source = parse_truth_source_from_mcp(&args)?;
        let store = self.truth_store.clone();
        let out = tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
            let preview = reference::preview_file(Path::new(&source.path))?;
            let can_load = preview.detected_format != TruthFormat::CustomText
                || source.format != TruthFormat::Auto
                || source.custom_mapping.is_some();
            let summary =
                if can_load { store.load_or_cached(&source).ok().map(|t| t.summary.clone()) } else { None };
            Ok(json!({
                "preview": preview,
                "summary": summary,
            }))
        })
        .await
        .map_err(|e| e.to_string())??;

        let fmt = out["preview"]["detectedFormat"].as_str().unwrap_or("unknown");
        Ok(ToolOutcome {
            summary: format!("解析动态参考真值预览（格式：{fmt}）"),
            text: serde_json::to_string_pretty(&out).unwrap_or_default(),
            target_page: Some("analysis".into()),
        })
    }

    async fn tool_reference_truth_evaluate(&self, args: Value) -> Result<ToolOutcome, String> {
        let raw_paths: Vec<String> = args
            .get("solutionPaths")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if raw_paths.is_empty() {
            return Err("请至少提供 1 个解算日志路径或会话目录（solutionPaths）".into());
        }
        if raw_paths.len() > 12 {
            return Err("单次最多同时评估 12 个解算结果".into());
        }
        let truth_val = args.get("truth").ok_or("缺少 truth 配置对象（至少需包含 path）")?;
        let source = parse_truth_source_from_mcp(truth_val)?;
        let top_anomalies = args.get("topAnomalies").and_then(Value::as_u64).unwrap_or(5).min(30) as usize;

        let store = self.truth_store.clone();
        let out = tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
            let traj = store.load_or_cached(&source)?;

            let mut log_paths: Vec<PathBuf> = Vec::new();
            for raw in &raw_paths {
                let p = PathBuf::from(raw);
                if p.is_dir() {
                    let found = results::find_solution_logs(&p);
                    if found.is_empty() {
                        return Err(format!("目录中未找到有效 Log=5 解算日志：{raw}"));
                    }
                    log_paths.extend(found);
                } else {
                    log_paths.push(p);
                }
            }
            if log_paths.len() > 12 {
                log_paths.truncate(12);
            }

            let mut reports: Vec<Value> = Vec::with_capacity(log_paths.len());
            for log_path in log_paths {
                let sol = results::read_solution(&log_path, None)?;
                let n = sol.epochs.len();
                let mut weeks = Vec::with_capacity(n);
                let mut tows = Vec::with_capacity(n);
                let mut xs = Vec::with_capacity(n);
                let mut ys = Vec::with_capacity(n);
                let mut zs = Vec::with_capacity(n);
                for ep in &sol.epochs {
                    weeks.push(ep.gps_week as i32);
                    tows.push(ep.tow);
                    xs.push(ep.x);
                    ys.push(ep.y);
                    zs.push(ep.z);
                }
                let eval = reference::evaluate_batch(&traj, &source.align, &weeks, &tows, &xs, &ys, &zs)?;

                let mut all_e = Vec::new();
                let mut all_n = Vec::new();
                let mut all_u = Vec::new();
                let mut all_h = Vec::new();
                let mut all_3d = Vec::new();

                let mut fix_e = Vec::new();
                let mut fix_n = Vec::new();
                let mut fix_u = Vec::new();
                let mut fix_h = Vec::new();
                let mut fix_3d = Vec::new();

                let mut fixed_total = 0usize;
                let mut carrier_total = 0usize;
                let mut anomalies: Vec<(f64, usize)> = Vec::new();

                for (i, ep) in sol.epochs.iter().enumerate() {
                    let is_fix = ep.solution == "FIX" || ep.solution == "HOLD";
                    let is_carrier = is_fix || ep.solution == "FLOAT" || ep.solution == "FLOFIX";
                    if is_fix {
                        fixed_total += 1;
                    }
                    if is_carrier {
                        carrier_total += 1;
                    }
                    if eval.status[i] == 0 {
                        continue;
                    }
                    let (ev, nv, uv) = (eval.e[i], eval.n[i], eval.u[i]);
                    let hv = (ev * ev + nv * nv).sqrt();
                    let d3 = (ev * ev + nv * nv + uv * uv).sqrt();
                    all_e.push(ev);
                    all_n.push(nv);
                    all_u.push(uv);
                    all_h.push(hv);
                    all_3d.push(d3);
                    if is_fix {
                        fix_e.push(ev);
                        fix_n.push(nv);
                        fix_u.push(uv);
                        fix_h.push(hv);
                        fix_3d.push(d3);
                    }
                    anomalies.push((d3, i));
                }

                anomalies.sort_by(|a, b| b.0.total_cmp(&a.0));
                let top: Vec<Value> = anomalies
                    .into_iter()
                    .take(top_anomalies)
                    .map(|(d3, i)| {
                        let ep = &sol.epochs[i];
                        json!({
                            "utc": ep.time,
                            "gpsWeek": ep.gps_week,
                            "tow": ep.tow,
                            "solution": ep.solution,
                            "matchKind": match eval.status[i] { 1 => "exact", 2 => "hermite", 3 => "linear", _ => "unmatched" },
                            "e": round4(eval.e[i]),
                            "n": round4(eval.n[i]),
                            "u": round4(eval.u[i]),
                            "err3d": round4(d3),
                        })
                    })
                    .collect();

                let fixed_rate_pct = if carrier_total > 0 {
                    round2(fixed_total as f64 / carrier_total as f64 * 100.0)
                } else {
                    0.0
                };

                reports.push(json!({
                    "name": sol.name,
                    "station": sol.station,
                    "logPath": sol.log_path,
                    "solutionMode": sol.solution_mode,
                    "totalEpochs": n,
                    "fixedEpochs": fixed_total,
                    "fixedRatePct": fixed_rate_pct,
                    "alignStats": eval.stats,
                    "metricsAllMatched": {
                        "e": summarize_axis(&all_e),
                        "n": summarize_axis(&all_n),
                        "u": summarize_axis(&all_u),
                        "horizontal": summarize_axis(&all_h),
                        "spatial3d": summarize_axis(&all_3d),
                    },
                    "metricsFixedMatched": {
                        "e": summarize_axis(&fix_e),
                        "n": summarize_axis(&fix_n),
                        "u": summarize_axis(&fix_u),
                        "horizontal": summarize_axis(&fix_h),
                        "spatial3d": summarize_axis(&fix_3d),
                    },
                    "topAnomalies": top,
                }));
            }

            Ok(json!({
                "truthSummary": traj.summary,
                "alignOptions": source.align,
                "results": reports,
            }))
        })
        .await
        .map_err(|e| e.to_string())??;

        let count = out["results"].as_array().map(|a| a.len()).unwrap_or(0);
        Ok(ToolOutcome {
            summary: format!("动态真值精度评估完成（{count} 组解算结果）"),
            text: serde_json::to_string_pretty(&out).unwrap_or_default(),
            target_page: Some("analysis".into()),
        })
    }

    fn tool_post_list_tasks(&self) -> Result<ToolOutcome, String> {
        let snap = self.native_runtime.snapshot();
        let mut completed_results = Vec::new();
        let tasks: Vec<Value> = snap
            .tasks
            .iter()
            .map(|t| {
                let res = t
                    .result_id
                    .as_deref()
                    .and_then(|rid| self.native_runtime.result(rid).ok())
                    .or_else(|| t.preview.clone());
                let log_path = res.as_ref().map(|r| r.log_path.clone());
                if let Some(r) = &res {
                    completed_results.push(json!({
                        "id": r.id,
                        "taskId": t.id,
                        "name": r.name,
                        "station": r.station,
                        "solutionMode": r.solution_mode,
                        "epochs": r.epochs.len(),
                        "logPath": r.log_path,
                        "outputDir": r.output_dir,
                    }));
                }
                json!({
                    "id": t.id,
                    "name": t.name,
                    "status": t.status,
                    "phase": t.phase,
                    "progress": t.progress,
                    "elapsedSec": t.elapsed_sec,
                    "outputDir": t.output_dir,
                    "runOpt": t.run_opt,
                    "resultId": t.result_id,
                    "logPath": log_path,
                    "error": t.error,
                })
            })
            .collect();
        let completed_count = completed_results.len();
        let payload = json!({
            "postprocessDir": self.paths.postprocess,
            "concurrency": snap.concurrency,
            "tasks": tasks,
            "completedResults": completed_results,
        });
        Ok(ToolOutcome {
            summary: format!("查询后处理任务列表（{} 个任务，{} 份结果）", snap.tasks.len(), completed_count),
            text: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            target_page: Some("post".into()),
        })
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn round4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

fn summarize_axis(values: &[f64]) -> Value {
    let valid: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    if valid.is_empty() {
        return json!({ "n": 0, "mean": null, "rms": null, "std": null, "p95": null, "max": null });
    }
    let n = valid.len();
    let mean = valid.iter().sum::<f64>() / n as f64;
    let rms = (valid.iter().map(|v| v * v).sum::<f64>() / n as f64).sqrt();
    let std = (valid.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>() / n as f64).sqrt();
    let mut mags: Vec<f64> = valid.iter().map(|v| v.abs()).collect();
    mags.sort_by(|a, b| a.total_cmp(b));
    let p95_idx = ((n - 1) as f64 * 0.95).round() as usize;
    let p95 = mags[p95_idx.min(n - 1)];
    let max = *mags.last().unwrap_or(&0.0);
    json!({
        "n": n,
        "mean": round4(mean),
        "rms": round4(rms),
        "std": round4(std),
        "p95": round4(p95),
        "max": round4(max),
    })
}

fn parse_truth_source_from_mcp(val: &Value) -> Result<TruthSourceConfig, String> {
    let path = val
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("缺少参考真值文件路径 path")?
        .to_string();

    let format = match val.get("format").and_then(Value::as_str).unwrap_or("auto") {
        "hw_trj" => TruthFormat::HwTrj,
        "rtklib_pos" => TruthFormat::RtklibPos,
        "nmea_gga" => TruthFormat::NmeaGga,
        "ipspos_log" => TruthFormat::IpsposLog,
        "custom_text" => TruthFormat::CustomText,
        _ => TruthFormat::Auto,
    };

    let custom_mapping: Option<CustomTruthMapping> = match val.get("customMapping") {
        Some(v) if !v.is_null() => {
            Some(serde_json::from_value(v.clone()).map_err(|e| format!("customMapping 格式错误：{e}"))?)
        }
        _ => None,
    };

    let fallback_date_utc = val
        .get("fallbackDateUtc")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut align = TruthAlignOptions::default();
    if let Some(a) = val.get("align").and_then(Value::as_object) {
        if let Some(m) = a.get("mode").and_then(Value::as_str) {
            align.mode = if m == "interpolate" { TruthAlignMode::Interpolate } else { TruthAlignMode::Exact };
        }
        if let Some(tol) = a.get("toleranceSec").and_then(Value::as_f64) {
            align.tolerance_sec = tol.max(0.0);
        }
        if let Some(gap) = a.get("maxGapSec").and_then(Value::as_f64) {
            align.max_gap_sec = gap.max(0.0);
        }
        if let Some(fo) = a.get("fixedOnly").and_then(Value::as_bool) {
            align.fixed_only = fo;
        }
        if let Some(ms) = a.get("maxSigma3dM").and_then(Value::as_f64) {
            align.max_sigma3d_m = Some(ms);
        }
        if let Some(off) = a.get("timeOffsetSec").and_then(Value::as_f64) {
            align.time_offset_sec = off;
        }
    }

    Ok(TruthSourceConfig { path, format, custom_mapping, fallback_date_utc, align })
}

struct CatalogStationMeta {
    country: Option<String>,
    lat: Option<f64>,
    lon: Option<f64>,
    xyz: Option<[f64; 3]>,
}

struct ToolOutcome {
    summary: String,
    text: String,
    target_page: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDateRange {
    pub start_date: String,
    pub end_date: String,
    pub days: i64,
    pub start_doy: u32,
    pub end_doy: u32,
    pub gps_week_start: i64,
    pub gps_week_end: i64,
}

fn gps_week_of(date: NaiveDate) -> i64 {
    let epoch = NaiveDate::from_ymd_opt(1980, 1, 6).unwrap();
    (date - epoch).num_days().div_euclid(7)
}

pub fn resolve_date_range(args: &Value) -> Result<ResolvedDateRange, String> {
    let (start, end) = if let Some(s) =
        args.get("startDate").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
    {
        let start = NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| "startDate 须为 YYYY-MM-DD 格式")?;
        let end = match args.get("endDate").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            Some(e) => {
                NaiveDate::parse_from_str(e, "%Y-%m-%d").map_err(|_| "endDate 须为 YYYY-MM-DD 格式")?
            }
            None => start,
        };
        (start, end)
    } else if let Some(year) = args.get("year").and_then(Value::as_i64) {
        let doy_start = args
            .get("doyStart")
            .or_else(|| args.get("doy"))
            .and_then(Value::as_u64)
            .ok_or("使用 year 时请同时提供 doyStart（1~366）")? as u32;
        let doy_end = args.get("doyEnd").and_then(Value::as_u64).map(|v| v as u32).unwrap_or(doy_start);
        let start = NaiveDate::from_yo_opt(year as i32, doy_start)
            .ok_or_else(|| format!("无效年积日：{year} 年 DOY {doy_start}"))?;
        let end = NaiveDate::from_yo_opt(year as i32, doy_end)
            .ok_or_else(|| format!("无效年积日：{year} 年 DOY {doy_end}"))?;
        (start, end)
    } else if let Some(week) = args.get("gpsWeek").and_then(Value::as_i64) {
        if !(0..=5000).contains(&week) {
            return Err("gpsWeek 超出有效范围".into());
        }
        let dow_start_opt = args.get("dowStart").and_then(Value::as_i64);
        let dow_end_opt = args.get("dowEnd").and_then(Value::as_i64);
        let (dow_start, dow_end) = match (dow_start_opt, dow_end_opt) {
            (Some(s), Some(e)) => (s, e),
            (Some(s), None) => (s, s),
            (None, Some(e)) => (0, e),
            (None, None) => (0, 6),
        };
        if !(0..=6).contains(&dow_start) || !(0..=6).contains(&dow_end) {
            return Err("GPS 周内天 dowStart / dowEnd 须在 0（周日）~ 6（周六）之间".into());
        }
        let epoch = NaiveDate::from_ymd_opt(1980, 1, 6).unwrap();
        let start = epoch + ChronoDuration::days(week * 7 + dow_start);
        let end = epoch + ChronoDuration::days(week * 7 + dow_end);
        (start, end)
    } else {
        return Err("请提供日期范围：startDate/endDate（YYYY-MM-DD）、year+doyStart/doyEnd 或 gpsWeek".into());
    };

    if end < start {
        return Err("结束日期不能早于开始日期".into());
    }
    let span = (end - start).num_days();
    if span > 120 {
        return Err("单次批量下载日期跨度最多 120 天".into());
    }
    Ok(ResolvedDateRange {
        start_date: start.format("%Y-%m-%d").to_string(),
        end_date: end.format("%Y-%m-%d").to_string(),
        days: span + 1,
        start_doy: start.ordinal(),
        end_doy: end.ordinal(),
        gps_week_start: gps_week_of(start),
        gps_week_end: gps_week_of(end),
    })
}

fn parse_solver_profile(val: Option<&Value>, mut base: HubSolverProfile) -> HubSolverProfile {
    let Some(obj) = val.and_then(Value::as_object) else {
        return base;
    };
    if let Some(m) = obj.get("mode").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase()) {
        match m.as_str() {
            "PPP-AR" | "PPPAR" => {
                base.mode = "PPP".into();
                base.ar_mode = Some("2".into());
            }
            "PPP-FLOAT" | "PPPFLOAT" => {
                base.mode = "PPP".into();
                base.ar_mode = Some("0".into());
            }
            "PPP-RTK" | "PPPRTK" => {
                base.mode = "PPP".into();
                base.ar_mode = Some("2".into());
            }
            "SPP" | "RTD" | "RTK" | "PPP" => {
                base.mode = m;
            }
            _ => {}
        }
    }
    if let Some(ar) = obj.get("arMode").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        base.ar_mode = Some(ar.to_string());
    }
    if let Some(motion) = obj.get("motion").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(motion.as_str(), "static" | "kinematic") {
            base.motion = motion.clone();
            if obj.get("dynamics").is_none() {
                base.dynamics = if motion == "static" { "STATIC".into() } else { "DEFAULT".into() };
            }
        }
    }
    if let Some(dyn_str) = obj.get("dynamics").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase())
    {
        if !dyn_str.is_empty() {
            base.dynamics = dyn_str;
        }
    }
    if let Some(oq) = obj.get("obsQuality").and_then(Value::as_str).map(|s| s.trim().to_ascii_uppercase()) {
        if !oq.is_empty() {
            base.obs_quality = oq;
        }
    }
    if let Some(sys) = obj.get("systems").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        base.systems = sys.to_string();
    }
    if let Some(elev) = obj.get("elevMaskDeg").and_then(Value::as_f64) {
        if elev.is_finite() && (0.0..=60.0).contains(&elev) {
            base.elev_mask_deg = elev;
        }
    }
    if let Some(iv) = obj.get("sampleIntervalSec").and_then(Value::as_f64) {
        if iv.is_finite() && (0.05..=300.0).contains(&iv) {
            base.sample_interval_sec = iv;
        }
    }
    if let Some(osb) = obj.get("ssrCodeOsb").and_then(Value::as_bool) {
        base.ssr_code_osb = osb;
    }
    base
}

fn infer_station_code(mountpoint: &str) -> String {
    let alnum: String = mountpoint.chars().filter(|c| c.is_ascii_alphanumeric()).take(4).collect();
    if alnum.is_empty() {
        mountpoint.to_ascii_uppercase()
    } else {
        alnum.to_ascii_uppercase()
    }
}

fn parse_xyz(val: Option<&Value>) -> Option<[f64; 3]> {
    let arr = val?.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    let x = arr[0].as_f64()?;
    let y = arr[1].as_f64()?;
    let z = arr[2].as_f64()?;
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some([x, y, z])
    } else {
        None
    }
}

fn parse_upper_string_list(val: Option<&Value>, fallback: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(arr) = val.and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let u = s.trim().to_ascii_uppercase();
                if !u.is_empty() && seen.insert(u.clone()) {
                    out.push(u);
                }
            }
        }
    }
    if out.is_empty() {
        for &f in fallback {
            out.push(f.to_string());
        }
    }
    out
}

fn parse_lower_string_list(val: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(arr) = val.and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let l = s.trim().to_ascii_lowercase();
                if !l.is_empty() && seen.insert(l.clone()) {
                    out.push(l);
                }
            }
        }
    }
    out
}

fn default_page_for_tool(tool: &str) -> Option<String> {
    if tool.starts_with("hub_") {
        Some("hub".into())
    } else if matches!(tool, "products_compare_orbits" | "products_compare_biases" | "products_convert_ssr") {
        Some("compare".into())
    } else if tool.starts_with("products_") {
        Some("config".into())
    } else if tool == "findu_help" {
        Some("intro".into())
    } else {
        None
    }
}

pub fn redact_sensitive(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                let kl = k.to_ascii_lowercase();
                if kl.contains("password")
                    || kl.contains("passwd")
                    || kl.contains("secret")
                    || kl.contains("token")
                    || kl == "authorization"
                {
                    out.insert(k.clone(), json!("***"));
                } else {
                    out.insert(k.clone(), redact_sensitive(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(redact_sensitive).collect()),
        _ => val.clone(),
    }
}

fn preview_redacted_args(val: &Value) -> String {
    let s = serde_json::to_string(&redact_sensitive(val)).unwrap_or_default();
    if s.chars().count() > 220 {
        let mut cut: String = s.chars().take(217).collect();
        cut.push_str("...");
        cut
    } else {
        s
    }
}

fn rpc_ok(id: Option<Value>, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "result": result
    })
}

fn rpc_error(id: Option<Value>, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn load_or_init_config(path: &Path) -> McpConfig {
    if let Ok(bytes) = fs::read(path) {
        if let Ok(mut cfg) = serde_json::from_slice::<McpConfig>(&bytes) {
            if cfg.port < 1024 {
                cfg.port = DEFAULT_MCP_PORT;
            }
            if cfg.token.trim().is_empty() {
                cfg.token = generate_token();
            }
            return cfg;
        }
    }
    let cfg = McpConfig::default();
    let _ = save_config(path, &cfg);
    cfg
}

fn save_config(path: &Path, cfg: &McpConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, bytes).map_err(|e| format!("写入 MCP 配置失败：{e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("保存 MCP 配置失败：{e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Tool & Prompt Schemas
// ---------------------------------------------------------------------------

pub fn tool_definitions() -> Value {
    serde_json::from_str(
        r#"[
        {
            "name": "findu_help",
            "description": "获取 FINDU GNSS 工作台（v1.0.4）详尽的功能介绍、模块说明、解算参数参考与常见工作流指引，并返回当前本机 IPSPOS 引擎与目录环境。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "topic": {
                        "type": "string",
                        "enum": ["all", "overview", "stream-hub", "downloads", "options", "workflows"],
                        "description": "查询主题，不传或传 all 返回全景说明"
                    },
                    "query": {
                        "type": "string",
                        "description": "可选关键词过滤（如 PPP-AR、DOY、SSR、OSB、DPAPI 等）"
                    }
                }
            }
        },
        {
            "name": "hub_list_state",
            "description": "查看 FINDU「流与站点」当前的 NTRIP 账号（密码已脱敏）、数据流与测站分组概览。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeStreams": { "type": "boolean", "description": "是否返回已配置的流列表（默认 true）" },
                    "includeInstances": { "type": "boolean", "description": "是否返回分组内测站实例列表（默认 true）" },
                    "groupFilter": { "type": "string", "description": "按分组名或 ID 子串过滤" }
                }
            }
        },
        {
            "name": "hub_probe_sourcetable",
            "description": "拉取并按条件过滤指定 NTRIP Caster 的挂载点源表（Sourcetable），支持按 OBS/EPH/SSR 类型、关键字、国家和卫星系统过滤。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "casterHost": { "type": "string", "description": "Caster 域名或 IP（如 products.igs-ip.net）；若传了 accountId/accountLabel 可省略" },
                    "casterPort": { "type": "integer", "description": "端口（默认 2101）" },
                    "accountId": { "type": "string", "description": "使用已配置的账号 ID 认证" },
                    "accountLabel": { "type": "string", "description": "使用已配置的账号名称认证" },
                    "kind": { "type": "string", "enum": ["OBS", "EPH", "SSR"], "description": "按流类型过滤" },
                    "query": { "type": "string", "description": "关键字过滤（匹配挂载点/网络/国家/描述）" },
                    "country": { "type": "string", "description": "国家三字码过滤（如 CHN、DEU、AUS）" },
                    "system": { "type": "string", "description": "卫星系统过滤（如 GPS、BDS、GAL、GLO）" },
                    "limit": { "type": "integer", "description": "最多返回条数（默认 50，上限 150）" }
                }
            }
        },
        {
            "name": "hub_upsert_account",
            "description": "新增或更新一个 NTRIP 产品/观测流账号（按 id 或同名 label 幂等更新）。密码通过本地加密存储，绝不在返回或日志中明文出现。",
            "inputSchema": {
                "type": "object",
                "required": ["label", "casterHost"],
                "properties": {
                    "id": { "type": "string", "description": "已有账号 ID（更新时可选，省略则按 label 匹配）" },
                    "label": { "type": "string", "description": "账号显示名称（如 WHU-Caster、IGS-BKG）" },
                    "casterHost": { "type": "string", "description": "Caster 主机地址" },
                    "casterPort": { "type": "integer", "description": "Caster 端口（默认 2101）" },
                    "user": { "type": "string", "description": "NTRIP 用户名（匿名源留空）" },
                    "password": { "type": "string", "description": "NTRIP 密码（更新已有账号且不改密码时可省略）" },
                    "poolTag": { "type": "string", "description": "同源多账号负载均衡池标签（可选）" },
                    "maxStreams": { "type": "integer", "description": "单账号最大并发流数（默认 32）" },
                    "enabled": { "type": "boolean", "description": "是否启用账号（默认 true）" }
                }
            }
        },
        {
            "name": "hub_batch_configure_group",
            "description": "一站式批量配置实时测站分组：自动复用或创建全部测站 OBS 流、广播星历 EPH 流、SSR 精密产品流（及可选 BIAS/ATMO/BASE 流），创建或更新目标分组并自动补齐全球测站参考坐标。适合同时配置几十个测站。",
            "inputSchema": {
                "type": "object",
                "required": ["groupName"],
                "properties": {
                    "groupId": { "type": "string", "description": "已有分组 ID（更新时可选，默认按 groupName 匹配）" },
                    "groupName": { "type": "string", "description": "测站分组名称" },
                    "color": { "type": "string", "description": "分组配色 Hex（如 #58d8af、#4ea1ff）" },
                    "accountId": { "type": "string", "description": "默认 NTRIP 账号 ID" },
                    "accountLabel": { "type": "string", "description": "默认 NTRIP 账号名称（自动匹配其 host/port）" },
                    "casterHost": { "type": "string", "description": "默认观测流 Caster 地址（传了账号时可省略）" },
                    "casterPort": { "type": "integer", "description": "默认观测流端口（默认 2101）" },
                    "productAccountId": { "type": "string", "description": "产品/星历流专用账号 ID（与观测流同源时省略）" },
                    "productAccountLabel": { "type": "string", "description": "产品/星历流专用账号名称" },
                    "productCasterHost": { "type": "string", "description": "产品/星历流专用 Caster 地址" },
                    "productCasterPort": { "type": "integer", "description": "产品/星历流专用端口" },
                    "ephMountpoint": { "type": "string", "description": "广播星历挂载点（如 RTCM3EPH01）" },
                    "productMountpoint": { "type": "string", "description": "实时 SSR 产品挂载点（如 SSRA00WHU0）" },
                    "productType": { "type": "string", "description": "产品协议类型（如 WHU、IGS、HAS、B2B、CLAS）" },
                    "biasMountpoint": { "type": "string", "description": "独立 OSB 偏差流挂载点（可选）" },
                    "atmoMountpoint": { "type": "string", "description": "区域大气增强流挂载点（可选）" },
                    "baseMountpoint": { "type": "string", "description": "RTK 基准站观测挂载点（可选）" },
                    "stations": {
                        "type": "array",
                        "description": "测站挂载点列表：可直接传字符串数组（如 [\"JFNG00CHN0\",\"WUH200CHN0\"]），也可传对象数组指定 stationCode/casterHost/referenceXyz",
                        "items": {
                            "oneOf": [
                                { "type": "string" },
                                {
                                    "type": "object",
                                    "required": ["mountpoint"],
                                    "properties": {
                                        "mountpoint": { "type": "string" },
                                        "stationCode": { "type": "string" },
                                        "name": { "type": "string" },
                                        "casterHost": { "type": "string" },
                                        "casterPort": { "type": "integer" },
                                        "accountId": { "type": "string" },
                                        "country": { "type": "string" },
                                        "latitude": { "type": "number" },
                                        "longitude": { "type": "number" },
                                        "referenceXyz": { "type": "array", "items": { "type": "number" }, "minItems": 3, "maxItems": 3 },
                                        "enabled": { "type": "boolean" }
                                    }
                                }
                            ]
                        }
                    },
                    "profile": {
                        "type": "object",
                        "description": "分组默认解算策略",
                        "properties": {
                            "mode": { "type": "string", "enum": ["SPP", "RTK", "PPP", "PPP-AR", "PPP-Float", "PPP-RTK"] },
                            "arMode": { "type": "string", "enum": ["0", "1", "2", "3"] },
                            "motion": { "type": "string", "enum": ["static", "kinematic"] },
                            "systems": { "type": "string", "description": "如 G,E,C,J 或 G,R,E,C,J" },
                            "elevMaskDeg": { "type": "number", "description": "高度截止角（度，默认 10）" },
                            "sampleIntervalSec": { "type": "number", "description": "采样间隔（秒，默认 1.0）" },
                            "ssrCodeOsb": { "type": "boolean" }
                        }
                    },
                    "workerThreads": { "type": "integer", "description": "解算并发线程数（1~16，默认 4）" },
                    "storageLevel": { "type": "integer", "description": "存储级别（0=精简 1=标准 2=完整，默认 1）" },
                    "retentionDays": { "type": "integer", "description": "保留天数（1~90，默认 3）" },
                    "enableStreams": { "type": "boolean", "description": "建流后是否启用流（默认 true）" },
                    "replaceInstances": { "type": "boolean", "description": "更新已有分组时是否覆盖原测站列表（默认 false 追加合并）" },
                    "autoStart": { "type": "boolean", "description": "保存后是否立即启动分组解算（默认 false，需开启「解算启停控制」权限）" },
                    "dryRun": { "type": "boolean", "description": "仅预览计划变更不实际写入（默认 false）" }
                }
            }
        },
        {
            "name": "hub_control_group",
            "description": "启动或停止一个已配置的实时测站分组（需在 MCP 浮窗中开启「实时分组启停控制」权限）。",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "groupId": { "type": "string" },
                    "groupName": { "type": "string" },
                    "action": { "type": "string", "enum": ["start", "stop"] }
                }
            }
        },
        {
            "name": "products_search_stations",
            "description": "检索 FINDU 内置的全球 500+ IGS 测站目录，支持按站名/国家（中英文如 CHN 或 中国）/大洲（如 AS 或 亚洲）/卫星系统（如 C 表示北斗）筛选。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "站名/代码/接收机关键字" },
                    "country": { "type": "string", "description": "国家代码或中文名（如 CHN、中国、AUS）" },
                    "continent": { "type": "string", "description": "大洲代码或中文名（如 AS、亚洲、EU、欧洲）" },
                    "system": { "type": "string", "description": "支持的卫星系统单字母（G/R/E/C/J）" },
                    "limit": { "type": "integer", "description": "最多返回站数（默认 50，上限 200）" },
                    "refresh": { "type": "boolean", "description": "是否联网刷新 IGS 测站目录（默认 false）" }
                }
            }
        },
        {
            "name": "products_probe_mirrors",
            "description": "探测各精密产品/观测数据下载镜像源（WHU、IGS、CDDIS、GFZ 等）的当前延迟与可用性。",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "products_download_plan",
            "description": "火力全开一站式批量下载：支持在一次调用中同时下发多天多站 IGS 观测（30s/01s）+ 多中心精密轨钟偏差 + 广播星历（SP3/CLK/BIA/NAV/ERP），并自动满线程（默认 8 线程）+ 多源镜像竞速并行下载。支持公历日期、年积日 DOY、GPS 周三种时间输入，Rust 端精确换算。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "startDate": { "type": "string", "description": "开始日期 YYYY-MM-DD（GPST）" },
                    "endDate": { "type": "string", "description": "结束日期 YYYY-MM-DD（省略则同 startDate，跨度最多 120 天）" },
                    "year": { "type": "integer", "description": "按年积日下载时的年份（如 2025）" },
                    "doyStart": { "type": "integer", "description": "起始年积日（1~366）" },
                    "doyEnd": { "type": "integer", "description": "结束年积日（省略则同 doyStart）" },
                    "gpsWeek": { "type": "integer", "description": "按 GPS 周下载时的周号（如 2350）" },
                    "dowStart": { "type": "integer", "description": "起始周内天（0=周日 .. 6=周六，不传则整周 0..6）" },
                    "dowEnd": { "type": "integer", "description": "结束周内天（0..6）" },
                    "stations": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "需要下载观测数据的 IGS 测站代码列表（1~200 站，如 [\"JFNG\",\"WUH2\",\"URUM\"]）"
                    },
                    "obsRate": { "type": "string", "enum": ["30s", "01s"], "description": "观测采样率（默认 30s）" },
                    "preparePost": { "type": "boolean", "description": "下载测站观测的同时是否自动配齐精密产品并生成批量 OPT（默认 false）" },
                    "centers": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["WHU", "COD", "GFZ", "IGS"] },
                        "description": "分析中心列表（默认 [\"WHU\"]）"
                    },
                    "grade": { "type": "string", "enum": ["best", "final", "rapid", "ultra", "rts"], "description": "产品等级（默认 best 自动择优；rts 仅支持 WHU）" },
                    "productTypes": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["sp3", "clk", "bia", "nav", "erp"] },
                        "description": "批量产品类型（sp3 轨道、clk 钟差、bia 偏差、nav 广播星历、erp 自转参数）"
                    },
                    "includeBroadcastNav": { "type": "boolean", "description": "快捷开关：自动加入 nav 广播星历" },
                    "includePreciseProducts": { "type": "boolean", "description": "快捷开关：自动加入 sp3/clk/bia/erp 全套精密产品" },
                    "mode": { "type": "string", "enum": ["ar", "float"], "description": "生成 OPT 时的解算模式（默认 ar）" },
                    "motion": { "type": "string", "enum": ["static", "kinematic"], "description": "生成 OPT 时的动态模式（默认 static）" },
                    "observationFile": { "type": "string", "description": "若仅针对单个本地 RINEX 观测文件自动配齐产品，传其绝对路径" },
                    "observationDate": { "type": "string", "description": "单观测文件手动指定日期（可选）" },
                    "workers": { "type": "integer", "description": "单任务并行下载线程数（1~8，默认 8 火力全开）" },
                    "switchSource": { "type": "boolean", "description": "多源镜像自动竞速与失败切换（默认 true）" },
                    "downloadAntenna": { "type": "boolean", "description": "同时配齐 IGS ATX 天线文件（默认 true）" },
                    "outputRoot": { "type": "string", "description": "自定义输出根目录（可选）" },
                    "localRoot": { "type": "string", "description": "已有本地产品缓存目录，命中时免重复下载（可选）" },
                    "dryRun": { "type": "boolean", "description": "仅核对日期换算与任务拆单计划，不实际开下（默认 false）" }
                }
            }
        },
        {
            "name": "products_list_jobs",
            "description": "查询 FINDU「数据与下载」任务队列的实时进度、输出路径与完成汇总。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "statusFilter": { "type": "string", "enum": ["all", "active", "succeeded", "failed"] },
                    "limit": { "type": "integer", "description": "最多返回条数（默认 20）" }
                }
            }
        },
        {
            "name": "products_cancel_job",
            "description": "取消正在排队或下载中的产品/观测下载任务。",
            "inputSchema": {
                "type": "object",
                "required": ["jobId"],
                "properties": {
                    "jobId": { "type": "string", "description": "下载任务 ID" }
                }
            }
        },
        {
            "name": "products_build_batch_opts",
            "description": "为已完成的批量观测下载任务补生成可导入「后处理」的批量 OPT 配置文件。",
            "inputSchema": {
                "type": "object",
                "required": ["jobId"],
                "properties": {
                    "jobId": { "type": "string" },
                    "centers": { "type": "array", "items": { "type": "string", "enum": ["WHU", "COD", "GFZ"] } },
                    "grade": { "type": "string", "enum": ["best", "final", "rapid", "ultra", "rts"] },
                    "mode": { "type": "string", "enum": ["ar", "float"] },
                    "motion": { "type": "string", "enum": ["static", "kinematic"] }
                }
            }
        },
        {
            "name": "hub_diagnose",
            "description": "实时集群健康巡检：快速聚焦异常账号（认证失败/缺密码）、断流/重连中的 NTRIP 流，以及未固定（Float）、卫星数过低或等待产品中的实时解算实例。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "groupFilter": { "type": "string", "description": "可选，按分组名或 ID 子串过滤" }
                }
            }
        },
        {
            "name": "products_compare_orbits",
            "description": "调用 FINDU 专业轨道与钟差质检核评估多组 SP3/CLK（透明支持 .gz 压缩和纯 CLK 钟差对比），支持多组共同样本交集公平对比（commonSamples），返回各系统 RAC/钟差/SISRE 汇总、北斗 GEO/IGSO/MEO 分轨道精度及异常星列表。",
            "inputSchema": {
                "type": "object",
                "required": ["reference", "tests"],
                "properties": {
                    "reference": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "sp3": { "type": "array", "items": { "type": "string" } },
                            "clk": { "type": "array", "items": { "type": "string" } }
                        }
                    },
                    "tests": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "sp3": { "type": "array", "items": { "type": "string" } },
                                "clk": { "type": "array", "items": { "type": "string" } },
                                "orbitMode": { "type": "string", "enum": ["auto", "keep", "remove"] }
                            }
                        }
                    },
                    "exclude": { "type": "array", "items": { "type": "string" } },
                    "commonSamples": { "type": "boolean", "description": "是否仅在所有有效对比产品的共同卫星与历元交集上公平评估" }
                }
            }
        },
        {
            "name": "products_compare_biases",
            "description": "调用 FINDU 专业 Bias-SINEX（OSB）质检核，自动判别符号约定并扣除公共基准，评估码偏差、相位偏差及宽巷/窄巷一致性（透明支持 .gz 压缩）。",
            "inputSchema": {
                "type": "object",
                "required": ["reference", "tests"],
                "properties": {
                    "reference": {
                        "type": "object",
                        "required": ["files"],
                        "properties": {
                            "name": { "type": "string" },
                            "files": { "type": "array", "items": { "type": "string" } },
                            "clocks": { "type": "array", "items": { "type": "string" } },
                            "orbits": { "type": "array", "items": { "type": "string" } }
                        }
                    },
                    "tests": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["files"],
                            "properties": {
                                "name": { "type": "string" },
                                "files": { "type": "array", "items": { "type": "string" } },
                                "clocks": { "type": "array", "items": { "type": "string" } },
                                "orbits": { "type": "array", "items": { "type": "string" } },
                                "sign": { "type": "string", "enum": ["auto", "keep", "invert"] }
                            }
                        }
                    },
                    "exclude": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "products_convert_ssr",
            "description": "使用内置 IPSPOS 引擎将录制的实时改正流（RTCM/IGS SSR、Galileo HAS、北斗 PPP-B2b）转换为标准 SP3/CLK 或 Bias-SINEX 产品文件。",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "source", "ssr"],
                "properties": {
                    "kind": { "type": "string", "enum": ["orbit", "bias"] },
                    "source": { "type": "string", "enum": ["ssr", "has", "b2b"] },
                    "ssr": { "type": "string", "description": "录制的 SSR/HAS/B2b 文件路径" },
                    "bias": { "type": "string", "description": "可选的独立 OSB 流文件路径" },
                    "navi": { "type": "string", "description": "广播星历文件（RINEX NAV 或 RTCM 流）" },
                    "startTime": { "type": "string", "description": "可选 UTC 起始时间 YYYY-MM-DD HH:MM:SS" },
                    "name": { "type": "string" }
                }
            }
        },
        {
            "name": "reference_truth_preview",
            "description": "自动识别并预览动态参考真值文件（支持 HW_TRJ 组合导航 .ref、RTKLIB .pos、NMEA-0183 GGA、IPSPOS SOL.log、自定义 CSV/文本；自动忽略姿态角），返回格式检测、历元数、采样率、是否含速度/方差及时间跨度。",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "真值文件绝对路径" },
                    "format": { "type": "string", "enum": ["auto", "hw_trj", "rtklib_pos", "nmea_gga", "ipspos_log", "custom_text"] },
                    "fallbackDateUtc": { "type": "string", "description": "仅 GGA 无 RMC/ZDA 时可选兜底 UTC 日期 YYYY-MM-DD" },
                    "customMapping": { "type": "object", "description": "自定义文本时的列映射配置" }
                }
            }
        },
        {
            "name": "reference_truth_evaluate",
            "description": "使用动态轨迹参考真值评估 1~12 组后处理 IPSPOS Log=5 解算日志（或会话目录），支持精确历元对齐与门控三次 Hermite/线性插值、固定解/σ3D 门控与 ±18s 闰秒偏差自动探测，返回 ENU/水平/3D RMS/P95/Max 指标、对齐统计及 Top-N 最大误差异常历元。",
            "inputSchema": {
                "type": "object",
                "required": ["solutionPaths", "truth"],
                "properties": {
                    "solutionPaths": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "后处理解算日志 .log 路径或会话目录列表（最多 12 个）"
                    },
                    "truth": {
                        "type": "object",
                        "required": ["path"],
                        "properties": {
                            "path": { "type": "string", "description": "动态参考真值文件路径" },
                            "format": { "type": "string", "enum": ["auto", "hw_trj", "rtklib_pos", "nmea_gga", "ipspos_log", "custom_text"] },
                            "fallbackDateUtc": { "type": "string" },
                            "customMapping": { "type": "object" },
                            "align": {
                                "type": "object",
                                "properties": {
                                    "mode": { "type": "string", "enum": ["exact", "interpolate"], "description": "默认 exact 精确对齐；interpolate 启用门控 Hermite/线性插值" },
                                    "toleranceSec": { "type": "number", "description": "精确匹配容差（秒，默认 0.01）" },
                                    "maxGapSec": { "type": "number", "description": "插值最大跨度（秒，默认 1.0）" },
                                    "fixedOnly": { "type": "boolean", "description": "是否仅使用真值固定解历元" },
                                    "maxSigma3dM": { "type": "number", "description": "可选真值 3D 标准差上限（米）" },
                                    "timeOffsetSec": { "type": "number", "description": "时间补偿（秒，如 +18/-18）" }
                                }
                            }
                        }
                    },
                    "topAnomalies": { "type": "integer", "description": "返回最大 3D 误差的前 N 个异常历元（默认 5，最多 30）" }
                }
            }
        },
        {
            "name": "post_list_tasks",
            "description": "查询当前 FINDU 后处理任务队列与已完成解算结果（含输出目录与 SOL.log 路径），便于直接联动 reference_truth_evaluate 做自动化精度评估。",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }
    ]"#,
    )
    .expect("valid MCP tool schemas")
}

fn prompt_definitions() -> Value {
    json!({
        "prompts": [
            {
                "name": "setup-ntrip-group",
                "description": "按自然语言需求批量配置 FINDU 实时流账号与多测站解算分组",
                "arguments": [
                    { "name": "goal", "description": "例如：把 WHU Caster 下亚太区 15 个站配到 PPP-AR 分组", "required": true }
                ]
            },
            {
                "name": "download-multiday-dataset",
                "description": "一次配置并全速并行下载多天观测 + 精密产品 + 广播星历",
                "arguments": [
                    { "name": "request", "description": "例如：2025年DOY 100-107中国5个IGS站30s观测 + WHU/COD精密轨钟偏差 + 广播星历", "required": true }
                ]
            },
            {
                "name": "findu-usage-guide",
                "description": "查询 FINDU GNSS 工作台的功能介绍、模块操作与参数建议",
                "arguments": [
                    { "name": "question", "description": "想了解的 FINDU 功能或操作问题", "required": true }
                ]
            },
            {
                "name": "evaluate-kinematic-truth",
                "description": "使用动态轨迹真值（HW_TRJ / RTKLIB .pos / NMEA / Log / 自定义）评估后处理解算精度并定位最大误差异常时段",
                "arguments": [
                    { "name": "solutionPath", "description": "后处理解算日志 .log 或目录路径", "required": true },
                    { "name": "truthPath", "description": "动态参考真值文件路径", "required": true }
                ]
            }
        ]
    })
}

fn render_prompt(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "setup-ntrip-group" => {
            let goal = args.get("goal").and_then(Value::as_str).unwrap_or("配置一个多测站实时解算分组");
            Ok(json!({
                "description": "批量配置 FINDU 流与站点分组",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("请使用 FINDU MCP 工具帮我完成实时流与测站分组配置：{goal}。先调用 hub_list_state 查看现有账号和分组，必要时用 hub_probe_sourcetable 确认挂载点，再用 hub_batch_configure_group 一次性完成配置并汇报结果。")
                    }
                }]
            }))
        }
        "download-multiday-dataset" => {
            let req = args.get("request").and_then(Value::as_str).unwrap_or("下载多天 IGS 观测与精密产品");
            Ok(json!({
                "description": "多天多类全速并行下载",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("请使用 FINDU MCP 工具帮我安排全速下载：{req}。如需挑站请先调用 products_search_stations，然后使用 products_download_plan 以满线程（workers=8）+ 多源竞速同时下发观测、精密产品和星历下载，并告诉我换算后的日期、年积日与任务 ID。")
                    }
                }]
            }))
        }
        "findu-usage-guide" => {
            let q = args.get("question").and_then(Value::as_str).unwrap_or("介绍 FINDU 的核心功能");
            Ok(json!({
                "description": "FINDU 功能介绍与使用指导",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("请先调用 findu_help 查阅 FINDU 官方内置说明，然后准确、简洁地回答我的问题：{q}")
                    }
                }]
            }))
        }
        "evaluate-kinematic-truth" => {
            let sol = args.get("solutionPath").and_then(Value::as_str).unwrap_or("");
            let truth = args.get("truthPath").and_then(Value::as_str).unwrap_or("");
            Ok(json!({
                "description": "动态轨迹真值精度评估与异常定位",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("请使用 FINDU MCP 工具 reference_truth_preview 和 reference_truth_evaluate 评估解算日志 `{sol}` 相对动态参考真值 `{truth}` 的 ENU 精度指标（RMS / P95 / Max / 固定率 / 覆盖率），并列出最大误差异常历元以便在实验台定位根因。")
                    }
                }]
            }))
        }
        _ => Err(format!("未知 Prompt：{name}")),
    }
}

// ---------------------------------------------------------------------------
// Minimal Loopback HTTP/1.1 Server (Zero Extra Crate Dependencies)
// ---------------------------------------------------------------------------

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn handle_http_connection(server: McpServer, mut stream: tokio::net::TcpStream) -> Result<(), String> {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err(status) => {
            let _ = write_http_response(
                &mut stream,
                status.0,
                "text/plain; charset=utf-8",
                &[],
                status.1.as_bytes(),
            )
            .await;
            return Ok(());
        }
    };

    // Strict loopback Host validation (prevents DNS rebinding attacks).
    if let Some(host) = req.headers.get("host") {
        if !is_loopback_host(host) {
            let _ = write_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                &[],
                b"Forbidden host",
            )
            .await;
            return Ok(());
        }
    }

    // Strict Origin validation when present.
    if let Some(origin) = req.headers.get("origin") {
        if !is_allowed_origin(origin) {
            let _ = write_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                &[],
                b"Forbidden origin",
            )
            .await;
            return Ok(());
        }
    }

    let path_only = req.path.split('?').next().unwrap_or(&req.path);

    if req.method == "OPTIONS" {
        let _ = write_http_response(
            &mut stream,
            "204 No Content",
            "text/plain",
            &[("Allow", "POST, DELETE, OPTIONS")],
            b"",
        )
        .await;
        return Ok(());
    }

    if req.method == "GET" && path_only == "/health" {
        let body = serde_json::to_vec(&json!({
            "ok": true,
            "app": "FINDU",
            "server": SERVER_NAME,
            "version": SERVER_VERSION
        }))
        .unwrap_or_default();
        let _ =
            write_http_response(&mut stream, "200 OK", "application/json; charset=utf-8", &[], &body).await;
        return Ok(());
    }

    if path_only != "/mcp" {
        let _ =
            write_http_response(&mut stream, "404 Not Found", "text/plain; charset=utf-8", &[], b"Not Found")
                .await;
        return Ok(());
    }

    // Token authentication check (constant-time comparison).
    let (require_token, expected_token) = {
        let st = server.state.lock().unwrap();
        (st.config.require_token, st.config.token.clone())
    };
    if require_token {
        let provided = extract_auth_token(&req.headers);
        if !provided.is_some_and(|tok| constant_time_eq(tok.as_bytes(), expected_token.as_bytes())) {
            let body = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "error": { "code": -32001, "message": "MCP 鉴权失败：缺少或无效的 Bearer Token" }
            }))
            .unwrap_or_default();
            let _ = write_http_response(
                &mut stream,
                "401 Unauthorized",
                "application/json; charset=utf-8",
                &[("WWW-Authenticate", "Bearer realm=\"FINDU-MCP\"")],
                &body,
            )
            .await;
            return Ok(());
        }
    }

    match req.method.as_str() {
        "DELETE" => {
            let _ = write_http_response(&mut stream, "204 No Content", "text/plain", &[], b"").await;
        }
        "GET" => {
            // Streamable HTTP spec allows 405 Method Not Allowed when server does not open an unsolicited SSE stream.
            let _ = write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "text/plain; charset=utf-8",
                &[("Allow", "POST, DELETE, OPTIONS")],
                b"GET SSE stream is not offered; use POST /mcp",
            )
            .await;
        }
        "POST" => {
            let payload: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    let body = serde_json::to_vec(&rpc_error(None, -32700, &format!("JSON 解析失败：{e}")))
                        .unwrap_or_default();
                    let _ = write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        "application/json; charset=utf-8",
                        &[],
                        &body,
                    )
                    .await;
                    return Ok(());
                }
            };
            let (resp_opt, session_id) = server.handle_jsonrpc_value(payload).await;
            match resp_opt {
                None => {
                    let _ = write_http_response(&mut stream, "202 Accepted", "text/plain", &[], b"").await;
                }
                Some(resp) => {
                    let body = serde_json::to_vec(&resp).unwrap_or_default();
                    let mut extra: Vec<(&str, String)> = Vec::new();
                    if let Some(sid) = session_id {
                        extra.push(("Mcp-Session-Id", sid));
                    }
                    let extra_refs: Vec<(&str, &str)> = extra.iter().map(|(k, v)| (*k, v.as_str())).collect();
                    let _ = write_http_response(
                        &mut stream,
                        "200 OK",
                        "application/json; charset=utf-8",
                        &extra_refs,
                        &body,
                    )
                    .await;
                }
            }
        }
        _ => {
            let _ = write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "text/plain; charset=utf-8",
                &[("Allow", "POST, DELETE, OPTIONS")],
                b"Method Not Allowed",
            )
            .await;
        }
    }
    Ok(())
}

async fn read_http_request(
    stream: &mut tokio::net::TcpStream,
) -> Result<HttpRequest, (&'static str, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut chunk))
            .await
            .map_err(|_| ("408 Request Timeout", "Request Timeout"))?
            .map_err(|_| ("400 Bad Request", "Read Error"))?;
        if n == 0 {
            return Err(("400 Bad Request", "Empty Request"));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_crlfcrlf(&buf) {
            header_end = pos;
            break;
        }
        if buf.len() > MAX_HTTP_HEADER_BYTES {
            return Err(("431 Request Header Fields Too Large", "Headers Too Large"));
        }
    }

    let head_str =
        std::str::from_utf8(&buf[..header_end]).map_err(|_| ("400 Bad Request", "Invalid UTF-8 Headers"))?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next().ok_or(("400 Bad Request", "Missing Request Line"))?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().ok_or(("400 Bad Request", "Missing Method"))?.to_ascii_uppercase();
    let path = parts.next().ok_or(("400 Bad Request", "Missing Path"))?.to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let mut body = buf[(header_end + 4)..].to_vec();
    let is_chunked =
        headers.get("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));

    if is_chunked {
        while !chunked_complete(&body) {
            if body.len() > MAX_HTTP_BODY_BYTES {
                return Err(("413 Payload Too Large", "Payload Too Large"));
            }
            let n = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut chunk))
                .await
                .map_err(|_| ("408 Request Timeout", "Body Timeout"))?
                .map_err(|_| ("400 Bad Request", "Body Read Error"))?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
        body = decode_chunked(&body).map_err(|_| ("400 Bad Request", "Invalid Chunked Body"))?;
    } else if let Some(cl_str) = headers.get("content-length") {
        let content_len: usize = cl_str.parse().map_err(|_| ("400 Bad Request", "Invalid Content-Length"))?;
        if content_len > MAX_HTTP_BODY_BYTES {
            return Err(("413 Payload Too Large", "Payload Too Large"));
        }
        while body.len() < content_len {
            let n = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut chunk))
                .await
                .map_err(|_| ("408 Request Timeout", "Body Timeout"))?
                .map_err(|_| ("400 Bad Request", "Body Read Error"))?;
            if n == 0 {
                return Err(("400 Bad Request", "Unexpected EOF"));
            }
            body.extend_from_slice(&chunk[..n]);
        }
        body.truncate(content_len);
    }

    Ok(HttpRequest { method, path, headers, body })
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<(), std::io::Error> {
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

fn find_crlfcrlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn chunked_complete(buf: &[u8]) -> bool {
    buf.windows(5).any(|w| w == b"0\r\n\r\n") || buf.starts_with(b"0\r\n")
}

pub fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let rest = raw.get(pos..).ok_or("chunked eof")?;
        let crlf = rest.windows(2).position(|w| w == b"\r\n").ok_or("chunk size missing")?;
        let size_line = std::str::from_utf8(&rest[..crlf]).map_err(|_| "invalid chunk size")?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| "bad chunk hex")?;
        pos += crlf + 2;
        if size == 0 {
            break;
        }
        if out.len().saturating_add(size) > MAX_HTTP_BODY_BYTES {
            return Err("chunked body too large".into());
        }
        let end = pos.checked_add(size).ok_or("overflow")?;
        let data = raw.get(pos..end).ok_or("truncated chunk")?;
        out.extend_from_slice(data);
        pos = end + 2;
    }
    Ok(out)
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    let without_port = if h.starts_with('[') {
        h.split(']').next().map(|s| format!("{s}]")).unwrap_or(h)
    } else {
        h.split(':').next().unwrap_or("").to_string()
    };
    matches!(without_port.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

pub fn is_allowed_origin(origin: &str) -> bool {
    let o = origin.trim().to_ascii_lowercase();
    if o == "null" {
        return false;
    }
    if let Some(rest) = o.strip_prefix("http://").or_else(|| o.strip_prefix("https://")) {
        let host = rest.split('/').next().unwrap_or("");
        return is_loopback_host(host);
    }
    o.starts_with("tauri://localhost") || o.starts_with("http://tauri.localhost")
}

fn extract_auth_token(headers: &HashMap<String, String>) -> Option<&str> {
    if let Some(auth) = headers.get("authorization") {
        if let Some(rest) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            return Some(rest.trim());
        }
    }
    headers.get("x-findu-token").map(|s| s.trim())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Stdio Bridge (`findyou --mcp-stdio`)
// ---------------------------------------------------------------------------

/// Runs a lightweight JSON-RPC stdio-to-HTTP bridge for MCP clients that only support `stdio`.
pub fn run_stdio_bridge(args: &[String]) -> i32 {
    let mut port_override: Option<u16> = None;
    let mut token_override: Option<String> =
        std::env::var("FINDU_MCP_TOKEN").ok().filter(|s| !s.trim().is_empty());

    if let Ok(url) = std::env::var("FINDU_MCP_URL") {
        if let Some(p) = parse_loopback_port(&url) {
            port_override = Some(p);
        }
    }

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--port" if i + 1 < args.len() => {
                if let Ok(p) = args[i + 1].parse::<u16>() {
                    port_override = Some(p);
                }
                i += 2;
            }
            "--url" if i + 1 < args.len() => {
                if let Some(p) = parse_loopback_port(&args[i + 1]) {
                    port_override = Some(p);
                }
                i += 2;
            }
            "--token" if i + 1 < args.len() => {
                token_override = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }

    let config_path =
        std::env::current_exe().ok().map(|exe| crate::paths::workspace(&exe).join("runtime/config/mcp.json"));

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let mut reader = BufReader::new(stdin.lock());
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return 1,
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = rpc_error(None, -32700, &format!("无效 JSON：{e}"));
                let _ = writeln!(out, "{err}");
                let _ = out.flush();
                continue;
            }
        };
        let req_id = parsed.get("id").cloned();
        let is_notification = req_id.is_none() && !parsed.is_array();

        // Reload config each call so token rotation or port change works seamlessly.
        let disk_cfg = config_path
            .as_ref()
            .and_then(|p| fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<McpConfig>(&b).ok());
        let port = port_override.or_else(|| disk_cfg.as_ref().map(|c| c.port)).unwrap_or(DEFAULT_MCP_PORT);
        let token = token_override
            .clone()
            .or_else(|| disk_cfg.as_ref().filter(|c| c.require_token).map(|c| c.token.clone()));

        match post_loopback_mcp(port, token.as_deref(), trimmed.as_bytes()) {
            Ok((202, _)) => {}
            Ok((status, body)) if (200..300).contains(&status) => {
                if !is_notification && !body.is_empty() {
                    if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                        let _ = writeln!(out, "{val}");
                        let _ = out.flush();
                    }
                }
            }
            Ok((401, _)) => {
                if !is_notification {
                    let err = rpc_error(
                        req_id,
                        -32001,
                        "FINDU MCP Token 校验失败，请检查 FINDU 顶栏 MCP 浮窗中的最新 Token。",
                    );
                    let _ = writeln!(out, "{err}");
                    let _ = out.flush();
                }
            }
            Ok((status, body)) => {
                if !is_notification {
                    let msg = String::from_utf8_lossy(&body);
                    let err =
                        rpc_error(req_id, -32000, &format!("FINDU MCP 返回 HTTP {status}: {}", msg.trim()));
                    let _ = writeln!(out, "{err}");
                    let _ = out.flush();
                }
            }
            Err(_) => {
                if !is_notification {
                    let err = rpc_error(
                        req_id,
                        -32000,
                        &format!(
                            "无法连接 FINDU 本地 MCP 服务（127.0.0.1:{port}）。请先启动 FINDU 桌面端，并在顶部栏点击「MCP」浮窗开启服务。"
                        ),
                    );
                    let _ = writeln!(out, "{err}");
                    let _ = out.flush();
                }
            }
        }
    }
    0
}

fn parse_loopback_port(url: &str) -> Option<u16> {
    let rest = url.trim().strip_prefix("http://")?;
    let host_port = rest.split('/').next()?;
    let (host, port_str) = host_port.rsplit_once(':')?;
    if !is_loopback_host(host) {
        return None;
    }
    port_str.parse::<u16>().ok()
}

fn post_loopback_mcp(port: u16, token: Option<&str>, body: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let mut req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    stream.write_all(body).map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let sep = find_crlfcrlf(&raw).ok_or("malformed http response")?;
    let head = std::str::from_utf8(&raw[..sep]).map_err(|_| "invalid response headers")?;
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(500);
    let is_chunked = head.to_ascii_lowercase().contains("transfer-encoding: chunked");
    let payload = &raw[(sep + 4)..];
    let decoded = if is_chunked { decode_chunked(payload)? } else { payload.to_vec() };
    Ok((status, decoded))
}

// ---------------------------------------------------------------------------
// Tauri Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn mcp_status(server: tauri::State<'_, McpServer>) -> McpStatus {
    server.status()
}

#[tauri::command]
pub async fn mcp_update_config(
    patch: McpConfigPatch,
    server: tauri::State<'_, McpServer>,
) -> Result<McpStatus, String> {
    server.update_config(patch).await
}

#[tauri::command]
pub fn mcp_regenerate_token(server: tauri::State<'_, McpServer>) -> Result<McpStatus, String> {
    server.regenerate_token()
}

#[tauri::command]
pub fn mcp_clear_logs(server: tauri::State<'_, McpServer>) -> McpStatus {
    server.clear_logs();
    server.status()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_server(name: &str) -> (PathBuf, McpServer) {
        let dir = std::env::temp_dir().join(format!("findu-mcp-test-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let engine = dir.join("engine");
        fs::create_dir_all(&engine).unwrap();
        let paths = RuntimePaths {
            workspace: dir.to_string_lossy().into_owned(),
            root: dir.to_string_lossy().into_owned(),
            postprocess: dir.join("postprocess").to_string_lossy().into_owned(),
            realtime: dir.join("realtime").to_string_lossy().into_owned(),
            cache: dir.join("cache").to_string_lossy().into_owned(),
            logs: dir.join("logs").to_string_lossy().into_owned(),
        };
        let live_hub = LiveHub::new(engine.clone(), dir.join("realtime"));
        let stream_hub = StreamHub::new_with_user_sync(dir.clone(), engine.clone(), false);
        let products = Products::new(dir.clone(), dir.join("tools"), dir.join("python"));
        let native_runtime = NativeRuntime::new(engine, dir.join("postprocess"));
        let server = McpServer::new(dir.clone(), stream_hub, live_hub, products, native_runtime, paths);
        (dir, server)
    }

    #[test]
    fn date_range_supports_calendar_doy_and_gps_week() {
        let cal = resolve_date_range(&json!({ "startDate": "2025-04-10", "endDate": "2025-04-12" })).unwrap();
        assert_eq!(cal.start_date, "2025-04-10");
        assert_eq!(cal.end_date, "2025-04-12");
        assert_eq!(cal.days, 3);
        assert_eq!(cal.start_doy, 100);
        assert_eq!(cal.end_doy, 102);

        // Leap year DOY 60 -> 2024-02-29
        let leap = resolve_date_range(&json!({ "year": 2024, "doyStart": 60, "doyEnd": 61 })).unwrap();
        assert_eq!(leap.start_date, "2024-02-29");
        assert_eq!(leap.end_date, "2024-03-01");
        assert_eq!(leap.days, 2);

        // GPS Week 0 -> 1980-01-06 .. 1980-01-12
        let wk = resolve_date_range(&json!({ "gpsWeek": 0 })).unwrap();
        assert_eq!(wk.start_date, "1980-01-06");
        assert_eq!(wk.end_date, "1980-01-12");
        assert_eq!(wk.days, 7);
        assert_eq!(wk.gps_week_start, 0);
        assert_eq!(wk.gps_week_end, 0);

        // Reject spans > 120 days
        assert!(resolve_date_range(&json!({ "startDate": "2025-01-01", "endDate": "2025-07-01" })).is_err());
    }

    #[test]
    fn loopback_and_redaction_rules_are_enforced() {
        assert!(is_loopback_host("127.0.0.1:17420"));
        assert!(is_loopback_host("localhost:17420"));
        assert!(is_loopback_host("[::1]:17420"));
        assert!(!is_loopback_host("evil.com:17420"));
        assert!(!is_loopback_host("127.0.0.1.evil.com"));

        assert!(is_allowed_origin("http://127.0.0.1:1420"));
        assert!(is_allowed_origin("http://localhost:3000"));
        assert!(is_allowed_origin("tauri://localhost"));
        assert!(!is_allowed_origin("https://attacker.example"));
        assert!(!is_allowed_origin("null"));

        let redacted = redact_sensitive(&json!({
            "label": "WHU",
            "password": "super-secret-password",
            "nested": { "apiToken": "abc", "user": "alice" }
        }));
        assert_eq!(redacted["password"], "***");
        assert_eq!(redacted["nested"]["apiToken"], "***");
        assert_eq!(redacted["nested"]["user"], "alice");
    }

    #[test]
    fn chunked_decoder_handles_multi_chunks() {
        let raw = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw).unwrap(), b"hello world");
    }

    #[tokio::test]
    async fn mcp_protocol_and_composite_tools_work_end_to_end() {
        let (dir, server) = temp_test_server("e2e");

        // 1. initialize
        let (init_resp, sid) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26" }
            }))
            .await;
        assert!(sid.is_some());
        let init_resp = init_resp.unwrap();
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "findu-mcp");

        // 2. tools/list & resources/list
        let (tools_resp, _) =
            server.handle_jsonrpc_value(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await;
        let tools = tools_resp.unwrap()["result"]["tools"].as_array().unwrap().clone();
        assert!(tools.iter().any(|t| t["name"] == "hub_batch_configure_group"));
        assert!(tools.iter().any(|t| t["name"] == "products_download_plan"));
        assert!(tools.iter().any(|t| t["name"] == "findu_help"));

        // 3. findu_help
        let (help_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "findu_help", "arguments": { "topic": "downloads" } }
            }))
            .await;
        let help_text = help_resp.unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string();
        assert!(help_text.contains("products_download_plan"));

        // 4. hub_upsert_account + hub_batch_configure_group (real write, streams disabled so no network needed)
        let (acc_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "hub_upsert_account",
                    "arguments": {
                        "label": "WHU-TEST",
                        "casterHost": "ntrip.example.org",
                        "casterPort": 2101,
                        "user": "tester",
                        "password": "my-secret-pw"
                    }
                }
            }))
            .await;
        let acc_text = acc_resp.unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string();
        assert!(!acc_text.contains("my-secret-pw"));

        let (grp_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "hub_batch_configure_group",
                    "arguments": {
                        "groupName": "APAC-PPP-AR",
                        "accountLabel": "WHU-TEST",
                        "ephMountpoint": "RTCM3EPH01",
                        "productMountpoint": "SSRA00WHU0",
                        "productType": "WHU",
                        "stations": ["JFNG00CHN0", "WUH200CHN0", "URUM00CHN0"],
                        "profile": { "mode": "PPP-AR", "systems": "G,E,C,J", "elevMaskDeg": 10 },
                        "enableStreams": false
                    }
                }
            }))
            .await;
        let grp_val = grp_resp.unwrap();
        assert_eq!(grp_val["result"]["isError"], false);
        let grp_body: Value =
            serde_json::from_str(grp_val["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(grp_body["addedInstances"], 3);
        assert_eq!(grp_body["totalInstances"], 3);
        assert!(grp_body["defaultEphStreamId"].as_str().is_some());
        assert!(grp_body["defaultProductStreamId"].as_str().is_some());

        // 5. products_download_plan dryRun with DOY + obs + products
        let (dl_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "products_download_plan",
                    "arguments": {
                        "year": 2025,
                        "doyStart": 100,
                        "doyEnd": 104,
                        "stations": ["JFNG", "WUH2"],
                        "obsRate": "30s",
                        "centers": ["WHU", "COD"],
                        "productTypes": ["sp3", "clk", "bia", "nav"],
                        "dryRun": true
                    }
                }
            }))
            .await;
        let dl_val = dl_resp.unwrap();
        assert_eq!(dl_val["result"]["isError"], false);
        let dl_body: Value =
            serde_json::from_str(dl_val["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(dl_body["resolvedDates"]["days"], 5);
        assert_eq!(dl_body["jobs"].as_array().unwrap().len(), 2);

        // 6. Audit logs must never contain raw password
        let status = server.status();
        assert!(status.recent_logs.iter().all(|e| !e.args_preview.contains("my-secret-pw")));

        // 7. Dynamic reference truth MCP tools: preview + evaluate
        let truth_path = dir.join("truth.pos");
        fs::write(
            &truth_path,
            "% GPST x-ecef(m) y-ecef(m) z-ecef(m) Q ns\n2294 177947.000 6378137.0000 0.0000 0.0000 1 20\n2294 177948.000 6378137.0000 10.0000 0.0000 1 20\n",
        )
        .unwrap();
        let sol_path = dir.join("SOL_KIN.log");
        fs::write(
            &sol_path,
            "# Program : IPSPOS BetaV635 Log=5\n# Mode : RTK\n#Week TOW UTC X Y Z Q\n# END OF HEADER\n2294 177947.0 20231226012529.00 6378137.0 0.03 0.04 7\n2294 177948.0 20231226012530.00 6378137.0 10.30 0.00 5\n",
        )
        .unwrap();

        let (pv_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "reference_truth_preview",
                    "arguments": { "path": truth_path.to_string_lossy() }
                }
            }))
            .await;
        let pv_val = pv_resp.unwrap();
        assert_eq!(pv_val["result"]["isError"], false);
        let pv_body: Value =
            serde_json::from_str(pv_val["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(pv_body["preview"]["detectedFormat"], "rtklib_pos");
        assert_eq!(pv_body["summary"]["epochCount"], 2);

        let (ev_resp, _) = server
            .handle_jsonrpc_value(json!({
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "reference_truth_evaluate",
                    "arguments": {
                        "solutionPaths": [sol_path.to_string_lossy()],
                        "truth": { "path": truth_path.to_string_lossy() },
                        "topAnomalies": 2
                    }
                }
            }))
            .await;
        let ev_val = ev_resp.unwrap();
        assert_eq!(ev_val["result"]["isError"], false);
        let ev_body: Value =
            serde_json::from_str(ev_val["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(ev_body["results"][0]["alignStats"]["exactMatched"], 2);
        assert_eq!(ev_body["results"][0]["metricsFixedMatched"]["horizontal"]["rms"], 0.05);
        assert_eq!(ev_body["results"][0]["topAnomalies"][0]["err3d"], 0.3);

        let _ = fs::remove_dir_all(dir);
    }
}
