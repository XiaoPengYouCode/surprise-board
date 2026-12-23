use crate::AppState;
use crate::auth::extract_bearer;
use crate::storage::{NewMediaRecord, StorageError};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_embed::Embed;
use serde::Deserialize;
use std::io::SeekFrom;
use std::str::FromStr;
use surprise_board_protocol::{
    ApiErrorBody, CreateRunRequest, HealthResponse, HeartbeatRequest, HeartbeatResponse,
    IngestEvalRequest, IngestMetricsRequest, MediaKind, ProjectName, QueryMetricsRequest, RunId,
    UpdateRunRequest,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;
use tower_http::decompression::RequestDecompressionLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;

#[derive(Embed)]
#[folder = "web/"]
struct WebAssets;

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    fn unauthorized(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: msg.into(),
        }
    }

    fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "bad_request",
            message: msg.into(),
        }
    }

    fn internal(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: msg.into(),
        }
    }
}

impl From<StorageError> for ApiError {
    fn from(err: StorageError) -> Self {
        match err {
            StorageError::RunNotFound(m) | StorageError::MediaNotFound(m) => Self {
                status: StatusCode::NOT_FOUND,
                code: "not_found",
                message: m,
            },
            StorageError::InvalidInput(m) => Self::bad_request(m),
            other => Self::internal(other.to_string()),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ApiErrorBody {
            error: self.message,
            code: self.code.to_owned(),
        };
        (self.status, Json(body)).into_response()
    }
}

#[derive(Debug, Deserialize)]
struct RunsQuery {
    project: Option<String>,
    token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenQuery {
    token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MediaUploadQuery {
    name: String,
    #[serde(default)]
    step: i64,
    #[serde(default = "default_media_kind")]
    kind: String,
}

fn default_media_kind() -> String {
    "video".into()
}

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/projects", get(list_projects))
        .route("/runs", get(list_runs).post(create_run))
        .route(
            "/runs/{run_id}",
            get(get_run).patch(update_run).delete(delete_run),
        )
        .route("/runs/{run_id}/heartbeat", post(heartbeat))
        .route("/runs/{run_id}/metrics", post(ingest_metrics))
        .route("/runs/{run_id}/evals", post(ingest_eval))
        .route("/runs/{run_id}/media", post(upload_media))
        .route("/metrics/query", post(query_metrics))
        .route("/media/{media_id}", get(serve_media))
        .route("/auth/verify", post(verify_write_token));

    Router::new()
        .nest("/api/v1", api)
        .route("/", get(serve_index))
        .route("/{*path}", get(serve_static))
        .layer(RequestDecompressionLayer::new())
        .layer(CompressionLayer::new())
        .layer(RequestBodyLimitLayer::new(256 * 1024 * 1024))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn check_write(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let token = extract_bearer(headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()));
    let proxy_user = headers.get("x-auth-user").and_then(|v| v.to_str().ok());
    if state.auth.authorize_write_request(token, proxy_user) {
        Ok(())
    } else {
        Err(ApiError::unauthorized("valid write bearer token required"))
    }
}

fn check_read(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<(), ApiError> {
    let has_auth_header = headers.contains_key(AUTHORIZATION);
    let header_token = extract_bearer(headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()));
    let candidate = header_token.or(query_token);
    let proxy_user = headers.get("x-auth-user").and_then(|v| v.to_str().ok());
    if state
        .auth
        .authorize_read_request(candidate, proxy_user, has_auth_header)
    {
        Ok(())
    } else {
        Err(ApiError::unauthorized("valid read bearer token required"))
    }
}

async fn health(State(state): State<AppState>) -> Result<Json<HealthResponse>, ApiError> {
    let storage = state.storage.clone();
    let (run_count, metric_point_count) =
        tokio::task::spawn_blocking(move || storage.health_stats())
            .await
            .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(HealthResponse {
        status: "ok".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        uptime_s: state.started_at.elapsed().as_secs(),
        run_count,
        metric_point_count,
        read_auth_required: state.auth.read_auth_required(),
    }))
}

async fn verify_write_token(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_write(&state, &headers)?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn list_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Result<Json<Vec<surprise_board_protocol::ProjectSummary>>, ApiError> {
    check_read(&state, &headers, q.token.as_deref())?;
    let storage = state.storage.clone();
    let projects = tokio::task::spawn_blocking(move || storage.list_projects())
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(projects))
}

async fn list_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RunsQuery>,
) -> Result<Json<Vec<surprise_board_protocol::RunSummary>>, ApiError> {
    check_read(&state, &headers, q.token.as_deref())?;
    let project = q
        .project
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(ProjectName::parse)
        .transpose()
        .map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let runs = tokio::task::spawn_blocking(move || storage.list_runs(project.as_ref()))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(runs))
}

async fn create_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateRunRequest>,
) -> Result<(StatusCode, Json<surprise_board_protocol::CreateRunResponse>), ApiError> {
    check_write(&state, &headers)?;
    let storage = state.storage.clone();
    let resp = tokio::task::spawn_blocking(move || storage.create_run(&req))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    let status = if resp.resumed {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(resp)))
}

async fn get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Query(q): Query<TokenQuery>,
) -> Result<Json<surprise_board_protocol::RunDetail>, ApiError> {
    check_read(&state, &headers, q.token.as_deref())?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let detail = tokio::task::spawn_blocking(move || storage.get_run_detail(&run_id))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(detail))
}

async fn update_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Json(req): Json<UpdateRunRequest>,
) -> Result<Json<surprise_board_protocol::RunSummary>, ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let updated = tokio::task::spawn_blocking(move || storage.update_run(&run_id, &req))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(updated))
}

async fn delete_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
) -> Result<StatusCode, ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let media_paths = tokio::task::spawn_blocking(move || storage.delete_run(&run_id))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    for rel in media_paths {
        let full = state.media_dir.join(rel);
        let _ = tokio::fs::remove_file(full).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn heartbeat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Json(req): Json<HeartbeatRequest>,
) -> Result<Json<HeartbeatResponse>, ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let server_time = tokio::task::spawn_blocking(move || storage.heartbeat(&run_id, req.state))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(HeartbeatResponse {
        ok: true,
        server_time,
    }))
}

async fn ingest_metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Json(req): Json<IngestMetricsRequest>,
) -> Result<Json<surprise_board_protocol::IngestMetricsResponse>, ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let resp = tokio::task::spawn_blocking(move || storage.ingest_metrics(&run_id, &req))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(resp))
}

async fn ingest_eval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Json(req): Json<IngestEvalRequest>,
) -> Result<Json<surprise_board_protocol::IngestEvalResponse>, ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let storage = state.storage.clone();
    let resp = tokio::task::spawn_blocking(move || storage.ingest_eval(&run_id, &req))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(resp))
}

async fn upload_media(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id_raw): Path<String>,
    Query(q): Query<MediaUploadQuery>,
    body: Bytes,
) -> Result<(StatusCode, Json<surprise_board_protocol::MediaRecord>), ApiError> {
    check_write(&state, &headers)?;
    let run_id = RunId::parse(&run_id_raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let clean_name = sanitize_filename(&q.name)?;
    let kind = MediaKind::from_str(&q.kind).map_err(|e| ApiError::bad_request(e.to_string()))?;
    if body.is_empty() {
        return Err(ApiError::bad_request("media body must not be empty"));
    }

    let mime_type = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && *s != "application/octet-stream")
        .map_or_else(
            || {
                mime_guess::from_path(&clean_name)
                    .first_or_octet_stream()
                    .essence_str()
                    .to_owned()
            },
            ToOwned::to_owned,
        );

    let media_id = ulid::Ulid::new().to_string().to_ascii_lowercase();
    let ext = std::path::Path::new(&clean_name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or("bin");
    let rel_path = format!("{}/{media_id}.{ext}", run_id.as_str());
    let full_path = state.media_dir.join(&rel_path);
    if let Some(parent) = full_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?;
    }
    let size_bytes = u64::try_from(body.len()).unwrap_or(0);
    tokio::fs::write(&full_path, &body)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;

    let storage = state.storage.clone();
    let rec = tokio::task::spawn_blocking(move || {
        storage.insert_media(&NewMediaRecord {
            id: &media_id,
            run_id: &run_id,
            name: &clean_name,
            kind,
            mime_type: &mime_type,
            step: q.step,
            size_bytes,
            rel_path: &rel_path,
        })
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))??;

    Ok((StatusCode::CREATED, Json(rec)))
}

async fn serve_media(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(media_id): Path<String>,
    Query(q): Query<TokenQuery>,
) -> Result<Response, ApiError> {
    check_read(&state, &headers, q.token.as_deref())?;
    let storage = state.storage.clone();
    let found = tokio::task::spawn_blocking(move || storage.get_media(&media_id))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;

    let full_path = state.media_dir.join(&found.rel_path);
    let mut file = tokio::fs::File::open(&full_path)
        .await
        .map_err(|e| ApiError::internal(format!("media file missing: {e}")))?;
    let total_len = file
        .metadata()
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
        .len();

    let range_header = headers.get(RANGE).and_then(|v| v.to_str().ok());
    if let Some((start, end)) = parse_byte_range(range_header, total_len) {
        let chunk_len = end - start + 1;
        let capped = usize::try_from(chunk_len.min(16 * 1024 * 1024)).unwrap_or(16 * 1024 * 1024);
        let actual_end = start + u64::try_from(capped).unwrap_or(0) - 1;
        file.seek(SeekFrom::Start(start))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?;
        let mut buf = vec![0u8; capped];
        file.read_exact(&mut buf)
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?;
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(CONTENT_TYPE, found.record.mime_type)
            .header(ACCEPT_RANGES, "bytes")
            .header(CONTENT_LENGTH, capped.to_string())
            .header(
                CONTENT_RANGE,
                format!("bytes {start}-{actual_end}/{total_len}"),
            )
            .header(CACHE_CONTROL, "public, max-age=86400")
            .body(axum::body::Body::from(buf))
            .map_err(|e| ApiError::internal(e.to_string()));
    }

    let bytes = tokio::fs::read(&full_path)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, found.record.mime_type)
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_LENGTH, bytes.len().to_string())
        .header(CACHE_CONTROL, "public, max-age=86400")
        .body(axum::body::Body::from(bytes))
        .map_err(|e| ApiError::internal(e.to_string()))
}

async fn query_metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<QueryMetricsRequest>,
) -> Result<Json<surprise_board_protocol::QueryMetricsResponse>, ApiError> {
    check_read(&state, &headers, q.token.as_deref())?;
    let storage = state.storage.clone();
    let resp = tokio::task::spawn_blocking(move || storage.query_metrics(&req))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    Ok(Json(resp))
}

async fn serve_index() -> Response {
    serve_asset("index.html")
}

async fn serve_static(Path(path): Path<String>) -> Response {
    let trimmed = path.trim_start_matches('/');
    if WebAssets::get(trimmed).is_some() {
        return serve_asset(trimmed);
    }
    serve_asset("index.html")
}

fn serve_asset(path: &str) -> Response {
    let Some(file) = WebAssets::get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let cache = if path.starts_with("vendor/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, mime.as_ref())
        .header(CACHE_CONTROL, cache)
        .body(axum::body::Body::from(file.data.into_owned()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn sanitize_filename(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err(ApiError::bad_request("media name must be 1..=160 bytes"));
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err(ApiError::bad_request(
            "media name must be a single file name",
        ));
    }
    Ok(trimmed.to_owned())
}

fn parse_byte_range(header: Option<&str>, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header?.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}
