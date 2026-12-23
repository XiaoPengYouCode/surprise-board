use anyhow::{Context, Result};
use clap::Parser;
use std::net::SocketAddr;
use std::path::PathBuf;
use surprise_board_protocol::ApiToken;
use surprise_board_server::{AppState, ServerConfig, build_router};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "surprise-board-server",
    version,
    about = "High-performance self-hosted ML/RL experiment tracking server"
)]
struct Args {
    #[arg(long, env = "SURPRISE_BOARD_BIND", default_value = "127.0.0.1:8080")]
    bind: SocketAddr,

    #[arg(long, env = "SURPRISE_BOARD_DATA_DIR")]
    data_dir: Option<PathBuf>,

    #[arg(long, env = "SURPRISE_BOARD_TOKEN")]
    write_token: String,

    #[arg(long, env = "SURPRISE_BOARD_READ_TOKEN")]
    read_token: Option<String>,

    #[arg(long, env = "SURPRISE_BOARD_STALE_TIMEOUT_SECS", default_value_t = 180)]
    stale_timeout_secs: i64,

    #[arg(long, env = "SURPRISE_BOARD_TRUST_PROXY_AUTH", default_value_t = false)]
    trust_proxy_auth: bool,
}

fn default_xdg_data_dir() -> PathBuf {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("surprise-board");
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("surprise-board");
    }
    PathBuf::from("./data")
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("surprise_board_server=info,tower_http=info")),
        )
        .with_target(false)
        .compact()
        .init();

    let args = Args::parse();
    let data_dir = args.data_dir.unwrap_or_else(default_xdg_data_dir);
    let write_token = ApiToken::parse(&args.write_token)
        .context("invalid --write-token / SURPRISE_BOARD_TOKEN")?;
    let read_token = args
        .read_token
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(ApiToken::parse)
        .transpose()
        .context("invalid --read-token / SURPRISE_BOARD_READ_TOKEN")?;

    let state = AppState::open(ServerConfig {
        data_dir: data_dir.clone(),
        write_token,
        read_token,
        trust_proxy_auth: args.trust_proxy_auth,
    })?;
    if args.stale_timeout_secs > 0 {
        let storage = state.storage.clone();
        let timeout = args.stale_timeout_secs;
        if let Ok(reaped) = storage.mark_stale_runs(timeout)
            && reaped > 0
        {
            tracing::info!(
                reaped,
                timeout_secs = timeout,
                "marked stale runs as killed on startup"
            );
        }
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            loop {
                interval.tick().await;
                let st = storage.clone();
                match tokio::task::spawn_blocking(move || st.mark_stale_runs(timeout)).await {
                    Ok(Ok(reaped)) if reaped > 0 => {
                        tracing::info!(
                            reaped,
                            timeout_secs = timeout,
                            "marked stale runs as killed"
                        );
                    }
                    Ok(Err(err)) => {
                        tracing::warn!(%err, "failed to sweep stale runs");
                    }
                    Err(err) => {
                        tracing::warn!(%err, "stale-run reaper task join error");
                    }
                    _ => {}
                }
            }
        });
    }
    let router = build_router(state);

    let listener = tokio::net::TcpListener::bind(args.bind)
        .await
        .with_context(|| format!("failed to bind {}", args.bind))?;
    tracing::info!(
        bind = %args.bind,
        data_dir = %data_dir.display(),
        "surprise-board-server listening"
    );

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("HTTP server exited with error")?;
    Ok(())
}

async fn shutdown_signal() {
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
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("shutdown signal received, draining server");
}
