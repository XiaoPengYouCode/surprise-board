pub mod auth;
pub mod downsample;
pub mod http;
pub mod storage;

use crate::auth::AuthConfig;
use crate::storage::Storage;
use axum::Router;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use surprise_board_protocol::ApiToken;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub write_token: ApiToken,
    pub read_token: Option<ApiToken>,
    pub trust_proxy_auth: bool,
}

#[derive(Debug, Clone)]
pub struct AppState {
    pub storage: Arc<Storage>,
    pub auth: Arc<AuthConfig>,
    pub media_dir: PathBuf,
    pub started_at: Instant,
}

impl AppState {
    pub fn open(config: ServerConfig) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&config.data_dir)?;
        let media_dir = config.data_dir.join("media");
        std::fs::create_dir_all(&media_dir)?;
        let db_path = config.data_dir.join("surprise-board.db");
        let storage = Storage::open(&db_path)?;
        Ok(Self {
            storage: Arc::new(storage),
            auth: Arc::new(AuthConfig::new(
                config.write_token,
                config.read_token,
                config.trust_proxy_auth,
            )),
            media_dir,
            started_at: Instant::now(),
        })
    }
}

pub fn build_router(state: AppState) -> Router {
    http::router(state)
}
