#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod bias_compare;
mod dropped_files;
mod engine_daemon;
mod gnss_log;
mod input_path;
mod lab;
mod library;
mod live_hub;
mod live_log;
mod mcp;
mod mcp_docs;
mod native;
mod ntrip;
mod ntrip_transport;
mod options;
mod paths;
mod product_compare;
mod product_convert;
mod products;
mod realtime;
mod reference;
mod results;
mod sinex;
mod status_log;
mod stream_hub;
mod table;
mod wire;
use tauri::Manager;

#[tauri::command]
async fn analysis_candidates(path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let input = std::path::Path::new(&path);
        if !input.is_dir() {
            return vec![path];
        }
        results::find_solution_logs(input).iter().map(|p| options::display_path(p)).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn import_analysis(
    paths: Vec<String>,
    library: tauri::State<'_, std::sync::Arc<library::Library>>,
) -> Result<tauri::ipc::Response, String> {
    let lib = library.inner().clone();
    tauri::async_runtime::spawn_blocking(move || lib.import(paths).map(wire::response))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
fn analysis_catalog(
    library: tauri::State<'_, std::sync::Arc<library::Library>>,
) -> Result<Vec<library::Entry>, String> {
    library.catalog()
}
#[tauri::command]
async fn open_analysis(
    id: String,
    library: tauri::State<'_, std::sync::Arc<library::Library>>,
) -> Result<tauri::ipc::Response, String> {
    let lib = library.inner().clone();
    tauri::async_runtime::spawn_blocking(move || lib.open(&id).map(|r| wire::response(vec![r])))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
fn forget_analysis(
    id: String,
    library: tauri::State<'_, std::sync::Arc<library::Library>>,
) -> Result<(), String> {
    library.forget(&id)
}

#[tauri::command]
async fn import_sinex(
    path: String,
    products: tauri::State<'_, products::Products>,
) -> Result<sinex::SinexCatalog, String> {
    let py = products.python_path();
    tauri::async_runtime::spawn_blocking(move || {
        sinex::load_sinex_file(std::path::Path::new(&path), Some(&py))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn engine_info(runtime: tauri::State<'_, native::NativeRuntime>) -> Result<native::EngineInfo, String> {
    runtime.info()
}
#[tauri::command]
fn import_opts(paths: Vec<String>) -> Result<Vec<options::OptDocument>, String> {
    options::load(paths)
}
#[tauri::command]
fn submit_native(
    requests: Vec<native::RunRequest>,
    concurrency: usize,
    runtime: tauri::State<'_, native::NativeRuntime>,
) -> Result<Vec<String>, String> {
    runtime.submit(requests, concurrency)
}
#[tauri::command]
fn native_snapshot(runtime: tauri::State<'_, native::NativeRuntime>) -> native::NativeSnapshot {
    runtime.snapshot()
}
#[tauri::command]
async fn native_result(
    id: String,
    runtime: tauri::State<'_, native::NativeRuntime>,
) -> Result<tauri::ipc::Response, String> {
    let result = runtime.result(&id)?;
    tauri::async_runtime::spawn_blocking(move || wire::response(vec![result]))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn cancel_native(id: String, runtime: tauri::State<'_, native::NativeRuntime>) -> Result<(), String> {
    runtime.cancel(&id)
}

#[tauri::command]
fn import_realtime(path: String) -> Result<realtime::LiveDocument, String> {
    realtime::import(path)
}
#[tauri::command]
fn start_realtime(
    request: realtime::LiveRequest,
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<String, String> {
    runtime.start(request, session_id)
}
#[tauri::command]
fn stop_realtime(
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    runtime.stop(session_id.as_deref())
}
#[tauri::command]
fn pause_realtime(
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    runtime.pause(session_id.as_deref())
}
#[tauri::command]
fn resume_realtime(
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    runtime.resume(session_id.as_deref())
}
#[tauri::command]
fn reset_realtime(
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    runtime.reset(session_id.as_deref())
}
#[tauri::command]
fn realtime_overview(runtime: tauri::State<'_, live_hub::LiveHub>) -> Vec<realtime::LiveSnapshot> {
    runtime.overview()
}
#[tauri::command]
fn stop_all_realtime(runtime: tauri::State<'_, live_hub::LiveHub>) {
    runtime.stop_all_independent();
}
#[tauri::command]
fn remove_realtime(session_id: String, runtime: tauri::State<'_, live_hub::LiveHub>) -> Result<(), String> {
    runtime.remove(&session_id)
}
#[tauri::command]
fn rename_realtime(
    session_id: String,
    label: String,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    runtime.runtime(Some(&session_id))?.rename(&label)
}
/// One batched, incremental read per second for the detail session and live comparisons.
#[tauri::command]
fn realtime_deltas(
    requests: Vec<realtime::DeltaRequest>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<Vec<realtime::LiveDelta>, String> {
    runtime.deltas(&requests)
}

#[tauri::command]
fn runtime_paths(paths: tauri::State<'_, paths::RuntimePaths>) -> paths::RuntimePaths {
    paths.inner().clone()
}
#[tauri::command]
fn dismiss_native(ids: Vec<String>, runtime: tauri::State<'_, native::NativeRuntime>) -> Result<(), String> {
    runtime.dismiss(&ids)
}
#[tauri::command]
fn open_native_folder(id: String, runtime: tauri::State<'_, native::NativeRuntime>) -> Result<(), String> {
    open_folder(&runtime.directory(&id)?)
}
#[tauri::command]
fn open_live_folder(
    session_id: Option<String>,
    runtime: tauri::State<'_, live_hub::LiveHub>,
) -> Result<(), String> {
    open_folder(&runtime.directory(session_id.as_deref())?)
}
fn open_folder(path: &std::path::Path) -> Result<(), String> {
    let path = std::fs::canonicalize(path).map_err(|_| "目录尚未创建，或已被移动")?;
    if !path.is_dir() {
        return Err("目标不是目录".into());
    }
    std::process::Command::new(if cfg!(windows) { "explorer.exe" } else { "xdg-open" })
        .arg(options::display_path(&path))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn realtime_satellites(
    session_id: String,
    run_id: String,
    hub: tauri::State<'_, live_hub::LiveHub>,
) -> Result<serde_json::Value, String> {
    let runtime = hub.runtime(Some(&session_id))?;
    tauri::async_runtime::spawn_blocking(move || runtime.satellites(&run_id))
        .await
        .map_err(|e| e.to_string())?
}

fn main() {
    let cli_args: Vec<String> = std::env::args().skip(1).collect();
    if cli_args.iter().any(|a| a == "--mcp-stdio") {
        let code = mcp::run_stdio_bridge(&cli_args);
        std::process::exit(code);
    }

    let paths = paths::RuntimePaths::new(paths::workspace(&std::env::current_exe().expect("program path")))
        .expect("FINDYOU local runtime");
    let root = std::path::PathBuf::from(&paths.root);
    std::env::set_var("TEMP", root.join("cache/temp"));
    std::env::set_var("TMP", root.join("cache/temp"));
    std::env::set_var("TMPDIR", root.join("cache/temp"));
    let mut context = tauri::generate_context!();
    context.config_mut().app.app_directories_override =
        Some(tauri::utils::config::AppDirectoriesOverride::Directories(
            tauri::utils::config::AppDirectoryOverrides {
                config: Some(root.join("config")),
                data: Some(root.join("config")),
                local_data: Some(root.join("cache/webview")),
                cache: Some(root.join("cache")),
                log: Some(root.join("logs")),
            },
        ));
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(move |app| {
            let beside = std::env::current_exe()?.parent().unwrap().join("engine");
            let resource = native::platform::engine_resources(&app.path().resource_dir()?.join("engine"));
            let dev = native::platform::engine_resources(
                &std::path::PathBuf::from(&paths.workspace).join("resources/engine"),
            );
            let engine = if beside.join(native::platform::SOLVER).is_file() {
                beside
            } else if resource.join(native::platform::SOLVER).is_file() {
                resource
            } else {
                dev
            };
            let library = std::sync::Arc::new(library::Library::new(&root));
            let realtime_root = std::path::PathBuf::from(&paths.realtime);
            let daemon =
                std::sync::Arc::new(engine_daemon::EngineDaemon::new(engine.clone(), realtime_root.clone()));
            let live_hub_state = live_hub::LiveHub::new(engine.clone(), realtime_root)
                .with_daemon(daemon.clone())
                .with_library(library.clone());
            let stream_hub_state =
                stream_hub::StreamHub::new_with_user_sync(root.clone(), engine.clone(), true)
                    .with_daemon(daemon);
            let truth_store = reference::ReferenceTruthStore::new();
            let lab_runtime = std::sync::Arc::new(
                lab::LabRuntime::new(engine.clone(), root.join("lab")).with_truth_store(truth_store.clone()),
            );
            let native_runtime =
                native::NativeRuntime::new(engine, std::path::PathBuf::from(&paths.postprocess))
                    .with_library(library.clone());
            app.manage(live_hub_state.clone());
            app.manage(stream_hub_state.clone());
            app.manage(native_runtime.clone());
            app.manage(lab_runtime);
            let locate = |name: &str| {
                let beside = std::env::current_exe().unwrap().parent().unwrap().join(name);
                let resource = app.path().resource_dir().unwrap().join(name);
                if beside.is_dir() {
                    beside
                } else if resource.is_dir() {
                    resource
                } else {
                    std::path::PathBuf::from(&paths.workspace).join("resources").join(name)
                }
            };
            let mut runtime = locate("product-runtime");
            if !cfg!(windows) && !native::platform::python(&runtime).is_file() {
                runtime = locate("product-runtime-linux");
            }
            let products_state = products::Products::new(
                root.clone(),
                locate("product-tools"),
                native::platform::python(&runtime),
            );
            let mcp_server = mcp::McpServer::new(
                root.clone(),
                stream_hub_state,
                live_hub_state,
                products_state.clone(),
                native_runtime,
                paths.clone(),
            )
            .with_truth_store(truth_store.clone());
            app.manage(truth_store);
            mcp_server.attach_app(app.handle().clone());
            mcp_server.start_if_enabled();
            app.manage(products_state);
            app.manage(mcp_server);
            app.manage(paths);
            app.manage(library);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            product_compare::compare_products,
            dropped_files::expand_dropped_paths,
            bias_compare::compare_biases,
            product_convert::convert_ssr_products,
            ntrip::ntrip_sourcetable,
            ntrip::ntrip_probe,
            products::set_product_date,
            products::dismiss_products,
            products::product_jobs,
            products::start_product,
            products::retry_product,
            products::build_batch_opts,
            products::cancel_product,
            products::open_product_folder,
            products::product_station_catalog,
            products::refresh_product_stations,
            products::probe_product_mirrors,
            products::create_post_document,
            engine_info,
            import_opts,
            input_path::validate_input_path,
            input_path::classify_post_files,
            submit_native,
            native_snapshot,
            native_result,
            cancel_native,
            import_realtime,
            realtime::create_live_document,
            start_realtime,
            stop_realtime,
            pause_realtime,
            resume_realtime,
            reset_realtime,
            realtime_satellites,
            runtime_paths,
            dismiss_native,
            open_native_folder,
            open_live_folder,
            import_analysis,
            analysis_candidates,
            analysis_catalog,
            open_analysis,
            forget_analysis,
            import_sinex,
            reference::preview_reference_truth,
            reference::load_reference_truth,
            reference::evaluate_reference_truth,
            realtime_overview,
            stop_all_realtime,
            remove_realtime,
            rename_realtime,
            realtime_deltas,
            stream_hub::stream_hub_snapshot,
            stream_hub::upsert_hub_account,
            stream_hub::reveal_hub_account_password,
            stream_hub::remove_hub_account,
            stream_hub::upsert_hub_stream,
            stream_hub::batch_upsert_hub_streams,
            stream_hub::add_hub_streams_to_groups,
            stream_hub::remove_hub_stream,
            stream_hub::toggle_hub_stream,
            stream_hub::toggle_hub_stream_record,
            stream_hub::batch_toggle_hub_stream_record,
            stream_hub::batch_toggle_hub_streams,
            stream_hub::batch_retry_hub_streams,
            stream_hub::batch_remove_hub_streams,
            stream_hub::hub_storage_overview,
            stream_hub::maintain_hub_storage,
            stream_hub::prepare_hub_history_logs,
            stream_hub::prepare_live_history_log,
            stream_hub::prepare_hub_batch_history_logs,
            stream_hub::open_hub_storage_root,
            stream_hub::check_hub_solver_streams,
            stream_hub::check_live_request_streams,
            stream_hub::upsert_hub_group,
            stream_hub::duplicate_hub_group,
            stream_hub::transfer_hub_instances,
            stream_hub::remove_hub_group,
            stream_hub::start_hub_group,
            stream_hub::stop_hub_group,
            stream_hub::stop_all_hub,
            stream_hub::start_all_hub_groups,
            stream_hub::launch_hub_bulk,
            stream_hub::cancel_hub_bulk_launch,
            stream_hub::dismiss_hub_bulk_launch,
            stream_hub::toggle_hub_instance,
            stream_hub::batch_toggle_hub_instances,
            stream_hub::reset_hub_instance,
            stream_hub::set_hub_instance_reference_xyz,
            stream_hub::open_hub_stream_folder,
            stream_hub::open_hub_instance_folder,
            stream_hub::test_hub_stream_connection,
            stream_hub::focus_hub_instances,
            stream_hub::browse_hub_instance,
            stream_hub::hub_sourcetable,
            stream_hub::import_legacy_opt_to_hub,
            stream_hub::export_hub_config,
            stream_hub::import_hub_config,
            lab::lab_status,
            lab::lab_create_case,
            lab::lab_run_baseline,
            lab::lab_run_branch,
            lab::lab_capture_anchor,
            lab::lab_delete_anchor,
            lab::lab_cancel_run,
            lab::lab_poll_case,
            lab::lab_branch_overview,
            lab::lab_branch_compare,
            lab::lab_branch_window,
            lab::lab_branch_data,
            lab::lab_branch_bundle,
            lab::lab_warm_worker,
            lab::lab_epoch_detail,
            lab::lab_manage_branch,
            lab::lab_update_case,
            lab::lab_run_sweep,
            lab::lab_capture_ulog,
            lab::lab_open_folder,
            lab::lab_delete_case,
            mcp::mcp_status,
            mcp::mcp_update_config,
            mcp::mcp_regenerate_token,
            mcp::mcp_clear_logs
        ])
        .build(context)
        .expect("FINDYOU desktop startup failed")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<mcp::McpServer>().stop();
                app.state::<products::Products>().stop_all();
                app.state::<native::NativeRuntime>().cancel_all();
                app.state::<std::sync::Arc<lab::LabRuntime>>().cancel_all();
                let live_hub = app.state::<live_hub::LiveHub>();
                app.state::<stream_hub::StreamHub>().shutdown_all(&live_hub);
                live_hub.stop_all();
            }
        });
}
