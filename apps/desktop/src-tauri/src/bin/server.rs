use creatorflow_lib::updates::{import_build, supervisor};
use creatorflow_lib::{bind_and_start_server, serve_with_listener, state::AppConfig};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tracing::info;

const USAGE: &str =
    "creatorflow-server [--init HOME EXT_DIST | --stage HOME EXT_DIST | --managed HOME | --start-updated HOME SHA256 ACCOUNT JOB_ID...]";

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let mut managed = None;
    let mut trial = None;
    let mut _lease = None;
    match args.as_slice() {
        [] => {}
        [cmd, root, dist] if cmd == "--init" || cmd == "--stage" => {
            let release = import_build(Path::new(root), Path::new(dist), cmd == "--init")?;
            println!("{}", serde_json::to_string_pretty(&release)?);
            return Ok(());
        }
        [cmd, root, pin, account, ids @ ..] if cmd == "--start-updated" && !ids.is_empty() => {
            let root = Path::new(root);
            let pin = pin.to_string_lossy();
            let account = account.to_string_lossy();
            let ids = ids
                .iter()
                .map(|id| id.to_string_lossy().into_owned())
                .collect();
            let status = supervisor::start_updated(root, &pin, &account, ids)?;
            std::process::exit(status.code().unwrap_or(1));
        }
        [cmd, root] if cmd == "--managed" => {
            let status = supervisor::supervise(Path::new(root))?;
            std::process::exit(status.code().unwrap_or(1));
        }
        [cmd, root, rest @ ..] if cmd == "--worker" && rest.len() <= 1 => {
            let root = PathBuf::from(root).canonicalize()?;
            _lease = Some(supervisor::lock(&root, "worker.lock")?);
            managed = Some(root);
            if let Some(token) = rest.first() {
                trial = Some(token.to_string_lossy().parse::<uuid::Uuid>()?);
            }
        }
        _ => return Err(USAGE.into()),
    }
    // Keep Tokio worker pool compact for ultra-low RSS memory footprint
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;

    let code = runtime.block_on(async {
        let mut config = AppConfig::from_env();
        if managed.is_some() && !config.host.parse::<std::net::IpAddr>()?.is_loopback() {
            return Err("Managed updates require a loopback bind address".into());
        }
        if std::env::var("CREATORFLOW_PORT").is_err() {
            if let Ok(tmp_db) =
                creatorflow_lib::db::Database::open(&config.db_path, &config.media_dir, false)
            {
                if let Ok(settings) = tmp_db.get_settings() {
                    if settings.api_port > 0 {
                        config.port = settings.api_port;
                    }
                }
            }
        }
        let (addr, mut state, listener) = bind_and_start_server(config.clone()).await?;
        if let Some(root) = managed {
            state.db.count_works()?;
            if let Some(token) = trial {
                supervisor::worker_ready(&root, token)?;
            }
            let updates = Arc::get_mut(&mut state.updates).unwrap();
            updates.root = Some(root);
            updates.can_restart =
                std::env::var("CREATORFLOW_LAUNCHER_RESTART").as_deref() == Ok("1");
        }

        info!(
            "CreatorFlow headless server listening on http://{} (db: {}, ffmpeg: {}, ffprobe: {})",
            addr,
            config.db_path.display(),
            state.ffmpeg_path.is_some(),
            state.ffprobe_path.is_some()
        );

        let updates = state.updates.clone();
        let stop = updates.clone();
        let shutdown = async move {
            let ctrl_c = async {
                let _ = tokio::signal::ctrl_c().await;
            };

            #[cfg(unix)]
            let terminate = async {
                if let Ok(mut sig) =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                {
                    sig.recv().await;
                }
            };

            #[cfg(not(unix))]
            let terminate = std::future::pending::<()>();

            tokio::select! {
                _ = ctrl_c => {},
                _ = terminate => {},
                _ = stop.shutdown.notified() => {},
            }
            info!("Shutting down CreatorFlow server gracefully...");
        };

        serve_with_listener(listener, state, shutdown).await?;
        Ok::<i32, Box<dyn std::error::Error>>(updates.exit_code())
    })?;
    if code != 0 {
        drop(runtime);
        std::process::exit(code);
    }
    Ok(())
}
