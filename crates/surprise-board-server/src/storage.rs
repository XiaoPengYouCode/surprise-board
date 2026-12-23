use crate::downsample::{SamplePoint, lttb_downsample};
use chrono::Utc;
use r2d2::Pool;
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::str::FromStr;
use std::sync::{Mutex, RwLock};
use surprise_board_protocol::{
    CreateRunRequest, CreateRunResponse, EvalRecord, IngestEvalRequest, IngestEvalResponse,
    IngestMetricsRequest, IngestMetricsResponse, MediaKind, MediaRecord, MetricKey, ProjectName,
    ProjectSummary, QueryMetricsRequest, QueryMetricsResponse, RunDetail, RunId, RunState,
    RunSummary, SeriesData, UpdateRunRequest, XAxis,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("run `{0}` not found")]
    RunNotFound(String),
    #[error("media `{0}` not found")]
    MediaNotFound(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("connection pool error: {0}")]
    Pool(#[from] r2d2::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("internal lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Default)]
struct KeyCache {
    name_to_id: HashMap<String, i64>,
    id_to_name: HashMap<i64, String>,
}

#[derive(Debug)]
pub struct Storage {
    writer: Mutex<Connection>,
    readers: Pool<SqliteConnectionManager>,
    key_cache: RwLock<KeyCache>,
}

#[derive(Debug)]
pub struct NewMediaRecord<'a> {
    pub id: &'a str,
    pub run_id: &'a RunId,
    pub name: &'a str,
    pub kind: MediaKind,
    pub mime_type: &'a str,
    pub step: i64,
    pub size_bytes: u64,
    pub rel_path: &'a str,
}

const DEFAULT_PALETTE: [&str; 11] = [
    "#2563eb", "#0d9488", "#d97706", "#e11d48", "#7c3aed", "#059669", "#ea580c", "#0284c7",
    "#db2777", "#4f46e5", "#64748b",
];

struct RunEditRow {
    name: String,
    group: Option<String>,
    notes: Option<String>,
    tags_json: String,
    state: String,
    config_json: String,
    color: Option<String>,
}

struct MediaDbRow {
    id: String,
    run_id: String,
    name: String,
    kind: String,
    mime_type: String,
    step: i64,
    size_bytes: i64,
    rel_path: String,
    created_at: i64,
}

#[derive(Debug, Clone)]
pub struct MediaFileRecord {
    pub record: MediaRecord,
    pub rel_path: String,
}

impl Storage {
    pub fn open(db_path: &Path) -> Result<Self, StorageError> {
        let writer = Connection::open(db_path)?;
        configure_writer_connection(&writer)?;
        run_migrations(&writer)?;
        let cache = load_key_cache(&writer)?;

        let manager = SqliteConnectionManager::file(db_path)
            .with_flags(OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .with_init(|conn| {
                conn.execute_batch(
                    "PRAGMA query_only = ON;
                     PRAGMA busy_timeout = 5000;
                     PRAGMA cache_size = -16384;
                     PRAGMA mmap_size = 134217728;
                     PRAGMA temp_store = MEMORY;",
                )
            });
        let readers = Pool::builder().max_size(8).build(manager)?;

        Ok(Self {
            writer: Mutex::new(writer),
            readers,
            key_cache: RwLock::new(cache),
        })
    }

    pub fn health_stats(&self) -> Result<(usize, u64), StorageError> {
        let conn = self.readers.get()?;
        let runs: i64 = conn.query_row("SELECT COUNT(*) FROM runs", [], |row| row.get(0))?;
        let points: i64 =
            conn.query_row("SELECT COUNT(*) FROM metric_points", [], |row| row.get(0))?;
        Ok((
            usize::try_from(runs).unwrap_or(0),
            u64::try_from(points).unwrap_or(0),
        ))
    }

    pub fn create_run(&self, req: &CreateRunRequest) -> Result<CreateRunResponse, StorageError> {
        let now = Utc::now().timestamp();
        let name = req.name.trim();
        if name.is_empty() {
            return Err(StorageError::InvalidInput(
                "run name must not be empty".into(),
            ));
        }
        let run_id = match &req.run_id {
            Some(id) => id.clone(),
            None => RunId::parse(ulid::Ulid::new().to_string().to_ascii_lowercase())
                .map_err(|e| StorageError::InvalidInput(e.to_string()))?,
        };

        let mut conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing: Option<(String, String, i64, String)> = tx
            .query_row(
                "SELECT project, name, created_at, config_json FROM runs WHERE run_id = ?1",
                params![run_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;

        if let Some((proj_raw, existing_name, created_at, existing_cfg_json)) = existing {
            let mut merged_cfg: Value = serde_json::from_str(&existing_cfg_json)
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));
            merge_json(&mut merged_cfg, &req.config);
            let merged_cfg_json = serde_json::to_string(&merged_cfg)?;
            tx.execute(
                "UPDATE runs
                 SET state = ?2, updated_at = ?3, last_heartbeat_at = ?3, config_json = ?4
                 WHERE run_id = ?1",
                params![
                    run_id.as_str(),
                    RunState::Running.as_str(),
                    now,
                    merged_cfg_json
                ],
            )?;
            tx.commit()?;
            let project = ProjectName::parse(&proj_raw).unwrap_or_else(|_| req.project.clone());
            return Ok(CreateRunResponse {
                run_id,
                project,
                name: existing_name,
                state: RunState::Running,
                created_at,
                resumed: true,
            });
        }

        let color = if let Some(c) = &req.color {
            Some(validate_color(c)?)
        } else {
            let count: i64 = tx.query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0))?;
            let idx = usize::try_from(count).unwrap_or(0) % DEFAULT_PALETTE.len();
            Some(DEFAULT_PALETTE[idx].to_owned())
        };
        let tags_json = serde_json::to_string(&req.tags)?;
        let config_json = serde_json::to_string(&req.config)?;
        tx.execute(
            "INSERT INTO runs (
                run_id, project, name, group_name, notes, tags_json, state, host, color,
                config_json, summary_json, created_at, updated_at, last_heartbeat_at,
                last_step, last_wall_s, last_env_steps
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '{}', ?11, ?11, ?11, NULL, 0.0, 0)",
            params![
                run_id.as_str(),
                req.project.as_str(),
                name,
                req.group.as_deref(),
                req.notes.as_deref(),
                tags_json,
                RunState::Running.as_str(),
                req.host.as_deref(),
                color.as_deref(),
                config_json,
                now
            ],
        )?;
        tx.commit()?;

        Ok(CreateRunResponse {
            run_id,
            project: req.project.clone(),
            name: name.to_owned(),
            state: RunState::Running,
            created_at: now,
            resumed: false,
        })
    }

    pub fn update_run(
        &self,
        run_id: &RunId,
        req: &UpdateRunRequest,
    ) -> Result<RunSummary, StorageError> {
        let now = Utc::now().timestamp();
        let mut conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing: Option<RunEditRow> = tx
            .query_row(
                "SELECT name, group_name, notes, tags_json, state, config_json, color
                 FROM runs WHERE run_id = ?1",
                params![run_id.as_str()],
                |row| {
                    Ok(RunEditRow {
                        name: row.get(0)?,
                        group: row.get(1)?,
                        notes: row.get(2)?,
                        tags_json: row.get(3)?,
                        state: row.get(4)?,
                        config_json: row.get(5)?,
                        color: row.get(6)?,
                    })
                },
            )
            .optional()?;

        let Some(cur) = existing else {
            return Err(StorageError::RunNotFound(run_id.to_string()));
        };

        let next_name = match &req.name {
            Some(n) => {
                let trimmed = n.trim();
                if trimmed.is_empty() {
                    return Err(StorageError::InvalidInput(
                        "run name must not be empty".into(),
                    ));
                }
                trimmed.to_owned()
            }
            None => cur.name,
        };
        let next_group = match &req.group {
            Some(g) => g.clone(),
            None => cur.group,
        };
        let next_notes = match &req.notes {
            Some(n) => n.clone(),
            None => cur.notes,
        };
        let next_tags_json = match &req.tags {
            Some(t) => serde_json::to_string(t)?,
            None => cur.tags_json,
        };
        let next_state = req.state.map_or(cur.state, |s| s.as_str().to_owned());
        let next_cfg_json = if let Some(patch_cfg) = &req.config {
            let mut merged: Value = serde_json::from_str(&cur.config_json)
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));
            merge_json(&mut merged, patch_cfg);
            serde_json::to_string(&merged)?
        } else {
            cur.config_json
        };

        let next_color = match &req.color {
            Some(c) => Some(validate_color(c)?),
            None => cur.color,
        };

        tx.execute(
            "UPDATE runs
             SET name = ?2, group_name = ?3, notes = ?4, tags_json = ?5,
                 state = ?6, config_json = ?7, color = ?8, updated_at = ?9
             WHERE run_id = ?1",
            params![
                run_id.as_str(),
                next_name,
                next_group,
                next_notes,
                next_tags_json,
                next_state,
                next_cfg_json,
                next_color,
                now
            ],
        )?;
        tx.commit()?;
        drop(conn);

        self.get_run_summary(run_id)
    }

    pub fn heartbeat(&self, run_id: &RunId, state: Option<RunState>) -> Result<i64, StorageError> {
        let now = Utc::now().timestamp();
        let conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = if let Some(st) = state {
            conn.execute(
                "UPDATE runs SET last_heartbeat_at = ?2, updated_at = ?2, state = ?3 WHERE run_id = ?1",
                params![run_id.as_str(), now, st.as_str()],
            )?
        } else {
            conn.execute(
                "UPDATE runs
                 SET last_heartbeat_at = ?2,
                     state = CASE WHEN state = 'killed' THEN 'running' ELSE state END,
                     updated_at = CASE WHEN state = 'killed' THEN ?2 ELSE updated_at END
                 WHERE run_id = ?1",
                params![run_id.as_str(), now],
            )?
        };
        if changed == 0 {
            return Err(StorageError::RunNotFound(run_id.to_string()));
        }
        Ok(now)
    }

    pub fn mark_stale_runs(&self, timeout_secs: i64) -> Result<usize, StorageError> {
        if timeout_secs <= 0 {
            return Ok(0);
        }
        let now = Utc::now().timestamp();
        let cutoff = now - timeout_secs;
        let conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE runs
             SET state = 'killed', updated_at = ?2
             WHERE state = 'running' AND last_heartbeat_at < ?1",
            params![cutoff, now],
        )?;
        Ok(changed)
    }

    pub fn ingest_metrics(
        &self,
        run_id: &RunId,
        req: &IngestMetricsRequest,
    ) -> Result<IngestMetricsResponse, StorageError> {
        if req.steps.is_empty() {
            return Ok(IngestMetricsResponse {
                accepted_steps: 0,
                accepted_points: 0,
                last_step: None,
            });
        }

        let now = Utc::now().timestamp();
        let mut conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let run_meta: Option<(Option<i64>, f64, i64, String)> = tx
            .query_row(
                "SELECT last_step, last_wall_s, last_env_steps, summary_json
                 FROM runs WHERE run_id = ?1",
                params![run_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;

        let Some((mut max_step, mut max_wall, mut max_env_steps, summary_raw)) = run_meta else {
            return Err(StorageError::RunNotFound(run_id.to_string()));
        };

        let mut summary: BTreeMap<String, f64> =
            serde_json::from_str(&summary_raw).unwrap_or_default();

        let mut pending_keys: BTreeSet<&str> = BTreeSet::new();
        for step in &req.steps {
            for (k, &v) in &step.values {
                if v.is_finite() && MetricKey::parse(k).is_ok() {
                    pending_keys.insert(k.as_str());
                }
            }
        }
        let resolved_ids = self.intern_keys_in_tx(&tx, &pending_keys)?;
        let (accepted_steps, accepted_points) = insert_metric_steps_in_tx(
            &tx,
            run_id,
            &req.steps,
            &resolved_ids,
            &mut max_step,
            &mut max_wall,
            &mut max_env_steps,
            &mut summary,
        )?;

        let summary_json = serde_json::to_string(&summary)?;
        tx.execute(
            "UPDATE runs
             SET last_step = ?2, last_wall_s = ?3, last_env_steps = ?4,
                 summary_json = ?5, updated_at = ?6, last_heartbeat_at = ?6,
                 state = CASE WHEN state = 'killed' THEN 'running' ELSE state END
             WHERE run_id = ?1",
            params![
                run_id.as_str(),
                max_step,
                max_wall,
                max_env_steps,
                summary_json,
                now
            ],
        )?;
        tx.commit()?;

        Ok(IngestMetricsResponse {
            accepted_steps,
            accepted_points,
            last_step: max_step,
        })
    }

    pub fn ingest_eval(
        &self,
        run_id: &RunId,
        req: &IngestEvalRequest,
    ) -> Result<IngestEvalResponse, StorageError> {
        let now = Utc::now().timestamp();
        let clean_metrics: BTreeMap<String, f64> = req
            .metrics
            .iter()
            .filter(|(_, v)| v.is_finite())
            .map(|(k, v)| (k.clone(), *v))
            .collect();

        let mut conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let run_meta: Option<(f64, i64, String)> = tx
            .query_row(
                "SELECT last_wall_s, last_env_steps, summary_json FROM runs WHERE run_id = ?1",
                params![run_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((last_wall, last_env, summary_raw)) = run_meta else {
            return Err(StorageError::RunNotFound(run_id.to_string()));
        };

        let wall_s = req
            .wall_s
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(last_wall);
        let env_steps_i64 = req
            .env_steps
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(last_env);
        let metrics_json = serde_json::to_string(&clean_metrics)?;
        let details_json = req
            .details
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        tx.execute(
            "INSERT INTO eval_records (run_id, step, wall_s, env_steps, metrics_json, details_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(run_id, step) DO UPDATE SET
               wall_s = excluded.wall_s,
               env_steps = excluded.env_steps,
               metrics_json = excluded.metrics_json,
               details_json = excluded.details_json,
               created_at = excluded.created_at",
            params![
                run_id.as_str(),
                req.step,
                wall_s,
                env_steps_i64,
                metrics_json,
                details_json,
                now
            ],
        )?;
        let eval_id: i64 = tx.query_row(
            "SELECT id FROM eval_records WHERE run_id = ?1 AND step = ?2",
            params![run_id.as_str(), req.step],
            |row| row.get(0),
        )?;

        let prefixed: Vec<(String, f64)> = clean_metrics
            .iter()
            .map(|(k, &v)| {
                let full = if k.starts_with("eval/") {
                    k.clone()
                } else {
                    format!("eval/{k}")
                };
                (full, v)
            })
            .collect();
        let key_set: BTreeSet<&str> = prefixed.iter().map(|(k, _)| k.as_str()).collect();
        let resolved = self.intern_keys_in_tx(&tx, &key_set)?;
        let mut summary: BTreeMap<String, f64> =
            serde_json::from_str(&summary_raw).unwrap_or_default();
        project_eval_metrics_in_tx(
            &tx,
            run_id,
            req.step,
            wall_s,
            env_steps_i64,
            &prefixed,
            &resolved,
            &mut summary,
        )?;

        let next_summary = serde_json::to_string(&summary)?;
        tx.execute(
            "UPDATE runs SET summary_json = ?2, updated_at = ?3 WHERE run_id = ?1",
            params![run_id.as_str(), next_summary, now],
        )?;
        tx.commit()?;

        Ok(IngestEvalResponse {
            id: eval_id,
            step: req.step,
            metric_count: clean_metrics.len(),
        })
    }

    pub fn insert_media(&self, media: &NewMediaRecord<'_>) -> Result<MediaRecord, StorageError> {
        let now = Utc::now().timestamp();
        let size_i64 = i64::try_from(media.size_bytes)
            .map_err(|_| StorageError::InvalidInput("media file too large".into()))?;
        let conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM runs WHERE run_id = ?1",
                params![media.run_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(StorageError::RunNotFound(media.run_id.to_string()));
        }
        conn.execute(
            "INSERT INTO media_records
             (id, run_id, name, kind, mime_type, step, size_bytes, rel_path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                media.id,
                media.run_id.as_str(),
                media.name,
                media.kind.as_str(),
                media.mime_type,
                media.step,
                size_i64,
                media.rel_path,
                now
            ],
        )?;
        conn.execute(
            "UPDATE runs SET updated_at = ?2 WHERE run_id = ?1",
            params![media.run_id.as_str(), now],
        )?;
        Ok(MediaRecord {
            id: media.id.to_owned(),
            run_id: media.run_id.clone(),
            name: media.name.to_owned(),
            kind: media.kind,
            mime_type: media.mime_type.to_owned(),
            step: media.step,
            size_bytes: media.size_bytes,
            url: format!("/api/v1/media/{}", media.id),
            created_at: now,
        })
    }

    pub fn get_media(&self, media_id: &str) -> Result<MediaFileRecord, StorageError> {
        let conn = self.readers.get()?;
        let row: Option<MediaDbRow> = conn
            .query_row(
                "SELECT id, run_id, name, kind, mime_type, step, size_bytes, rel_path, created_at
                 FROM media_records WHERE id = ?1",
                params![media_id],
                |r| {
                    Ok(MediaDbRow {
                        id: r.get(0)?,
                        run_id: r.get(1)?,
                        name: r.get(2)?,
                        kind: r.get(3)?,
                        mime_type: r.get(4)?,
                        step: r.get(5)?,
                        size_bytes: r.get(6)?,
                        rel_path: r.get(7)?,
                        created_at: r.get(8)?,
                    })
                },
            )
            .optional()?;

        let Some(m) = row else {
            return Err(StorageError::MediaNotFound(media_id.to_owned()));
        };

        let run_id =
            RunId::parse(&m.run_id).map_err(|e| StorageError::InvalidInput(e.to_string()))?;
        let kind = MediaKind::from_str(&m.kind).unwrap_or(MediaKind::Video);
        Ok(MediaFileRecord {
            record: MediaRecord {
                url: format!("/api/v1/media/{}", m.id),
                id: m.id,
                run_id,
                name: m.name,
                kind,
                mime_type: m.mime_type,
                step: m.step,
                size_bytes: u64::try_from(m.size_bytes).unwrap_or(0),
                created_at: m.created_at,
            },
            rel_path: m.rel_path,
        })
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectSummary>, StorageError> {
        let conn = self.readers.get()?;
        let mut stmt = conn.prepare(
            "SELECT project,
                    COUNT(*) AS run_count,
                    SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS running_count,
                    MAX(updated_at) AS last_updated
             FROM runs
             GROUP BY project
             ORDER BY last_updated DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let proj: String = row.get(0)?;
            let total: i64 = row.get(1)?;
            let running: i64 = row.get(2)?;
            let updated: i64 = row.get(3)?;
            Ok((proj, total, running, updated))
        })?;
        let mut out = Vec::new();
        for item in rows {
            let (proj, total, running, updated) = item?;
            if let Ok(project) = ProjectName::parse(&proj) {
                out.push(ProjectSummary {
                    project,
                    run_count: usize::try_from(total).unwrap_or(0),
                    running_count: usize::try_from(running).unwrap_or(0),
                    last_updated_at: updated,
                });
            }
        }
        Ok(out)
    }

    pub fn list_runs(
        &self,
        project: Option<&ProjectName>,
    ) -> Result<Vec<RunSummary>, StorageError> {
        let conn = self.readers.get()?;
        let sql = if project.is_some() {
            "SELECT r.run_id, r.project, r.name, r.group_name, r.notes, r.tags_json, r.state, r.host,
                    r.color, r.created_at, r.updated_at, r.last_heartbeat_at, r.last_step, r.last_wall_s,
                    r.last_env_steps, r.config_json, r.summary_json,
                    (SELECT COUNT(*) FROM media_records m WHERE m.run_id = r.run_id),
                    (SELECT COUNT(*) FROM eval_records e WHERE e.run_id = r.run_id)
             FROM runs r
             WHERE r.project = ?1
             ORDER BY r.created_at DESC"
        } else {
            "SELECT r.run_id, r.project, r.name, r.group_name, r.notes, r.tags_json, r.state, r.host,
                    r.color, r.created_at, r.updated_at, r.last_heartbeat_at, r.last_step, r.last_wall_s,
                    r.last_env_steps, r.config_json, r.summary_json,
                    (SELECT COUNT(*) FROM media_records m WHERE m.run_id = r.run_id),
                    (SELECT COUNT(*) FROM eval_records e WHERE e.run_id = r.run_id)
             FROM runs r
             ORDER BY r.created_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = if let Some(proj) = project {
            stmt.query_map(params![proj.as_str()], parse_run_summary_row)?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            stmt.query_map([], parse_run_summary_row)?
                .collect::<Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    pub fn get_run_summary(&self, run_id: &RunId) -> Result<RunSummary, StorageError> {
        let conn = self.readers.get()?;
        conn.query_row(
            "SELECT r.run_id, r.project, r.name, r.group_name, r.notes, r.tags_json, r.state, r.host,
                    r.color, r.created_at, r.updated_at, r.last_heartbeat_at, r.last_step, r.last_wall_s,
                    r.last_env_steps, r.config_json, r.summary_json,
                    (SELECT COUNT(*) FROM media_records m WHERE m.run_id = r.run_id),
                    (SELECT COUNT(*) FROM eval_records e WHERE e.run_id = r.run_id)
             FROM runs r
             WHERE r.run_id = ?1",
            params![run_id.as_str()],
            parse_run_summary_row,
        )
        .optional()?
        .ok_or_else(|| StorageError::RunNotFound(run_id.to_string()))
    }

    pub fn get_run_detail(&self, run_id: &RunId) -> Result<RunDetail, StorageError> {
        let summary = self.get_run_summary(run_id)?;
        let conn = self.readers.get()?;

        let mut eval_stmt = conn.prepare(
            "SELECT id, step, wall_s, env_steps, metrics_json, details_json, created_at
             FROM eval_records WHERE run_id = ?1 ORDER BY step ASC",
        )?;
        let evals = eval_stmt
            .query_map(params![run_id.as_str()], |row| {
                let metrics_raw: String = row.get(4)?;
                let details_raw: Option<String> = row.get(5)?;
                let env_i64: i64 = row.get(3)?;
                Ok(EvalRecord {
                    id: row.get(0)?,
                    step: row.get(1)?,
                    wall_s: row.get(2)?,
                    env_steps: u64::try_from(env_i64).unwrap_or(0),
                    metrics: serde_json::from_str(&metrics_raw).unwrap_or_default(),
                    details: details_raw.and_then(|s| serde_json::from_str(&s).ok()),
                    created_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut media_stmt = conn.prepare(
            "SELECT id, name, kind, mime_type, step, size_bytes, created_at
             FROM media_records WHERE run_id = ?1 ORDER BY step ASC, created_at ASC",
        )?;
        let media = media_stmt
            .query_map(params![run_id.as_str()], |row| {
                let id: String = row.get(0)?;
                let kind_raw: String = row.get(2)?;
                let size_i64: i64 = row.get(5)?;
                Ok(MediaRecord {
                    url: format!("/api/v1/media/{id}"),
                    id,
                    run_id: run_id.clone(),
                    name: row.get(1)?,
                    kind: MediaKind::from_str(&kind_raw).unwrap_or(MediaKind::Video),
                    mime_type: row.get(3)?,
                    step: row.get(4)?,
                    size_bytes: u64::try_from(size_i64).unwrap_or(0),
                    created_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(RunDetail {
            summary,
            evals,
            media,
        })
    }

    pub fn delete_run(&self, run_id: &RunId) -> Result<Vec<String>, StorageError> {
        let mut conn = self.writer.lock().map_err(|_| StorageError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let media_paths: Vec<String> = {
            let mut stmt = tx.prepare("SELECT rel_path FROM media_records WHERE run_id = ?1")?;
            stmt.query_map(params![run_id.as_str()], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()?
        };

        tx.execute(
            "DELETE FROM metric_points WHERE run_id = ?1",
            params![run_id.as_str()],
        )?;
        tx.execute(
            "DELETE FROM eval_records WHERE run_id = ?1",
            params![run_id.as_str()],
        )?;
        tx.execute(
            "DELETE FROM media_records WHERE run_id = ?1",
            params![run_id.as_str()],
        )?;
        let deleted = tx.execute(
            "DELETE FROM runs WHERE run_id = ?1",
            params![run_id.as_str()],
        )?;
        if deleted == 0 {
            return Err(StorageError::RunNotFound(run_id.to_string()));
        }
        tx.commit()?;
        Ok(media_paths)
    }

    pub fn query_metrics(
        &self,
        req: &QueryMetricsRequest,
    ) -> Result<QueryMetricsResponse, StorageError> {
        if req.run_ids.is_empty() {
            return Ok(QueryMetricsResponse {
                x_axis: req.x_axis,
                keys: Vec::new(),
                series: BTreeMap::new(),
            });
        }

        let conn = self.readers.get()?;
        let max_points = req.max_points.min(20_000);
        let after_step = req.after_step.unwrap_or(i64::MIN);
        let target_keys = self.resolve_query_keys(&conn, &req.run_ids, req.keys.as_deref())?;

        let mut series: BTreeMap<String, BTreeMap<String, SeriesData>> = BTreeMap::new();
        let mut keys_out = Vec::with_capacity(target_keys.len());

        let mut stmt = conn.prepare_cached(
            "SELECT step, wall_s, env_steps, value
             FROM metric_points
             WHERE run_id = ?1 AND metric_id = ?2 AND step > ?3
             ORDER BY step ASC",
        )?;

        for (metric_id, metric_name) in target_keys {
            let mut by_run: BTreeMap<String, SeriesData> = BTreeMap::new();
            for run_id in &req.run_ids {
                if let Some(series_data) = load_series_for_run(
                    &mut stmt, run_id, metric_id, after_step, req.x_axis, max_points,
                )? {
                    by_run.insert(run_id.as_str().to_owned(), series_data);
                }
            }
            if !by_run.is_empty() {
                keys_out.push(metric_name.clone());
                series.insert(metric_name, by_run);
            }
        }

        Ok(QueryMetricsResponse {
            x_axis: req.x_axis,
            keys: keys_out,
            series,
        })
    }

    fn resolve_query_keys(
        &self,
        conn: &Connection,
        run_ids: &[RunId],
        filter_keys: Option<&[String]>,
    ) -> Result<Vec<(i64, String)>, StorageError> {
        let mut pairs = if let Some(keys) = filter_keys {
            let cache = self
                .key_cache
                .read()
                .map_err(|_| StorageError::LockPoisoned)?;
            keys.iter()
                .filter_map(|k| cache.name_to_id.get(k).map(|&id| (id, k.clone())))
                .collect::<Vec<_>>()
        } else {
            let mut id_set = BTreeSet::new();
            let mut stmt = conn
                .prepare_cached("SELECT DISTINCT metric_id FROM metric_points WHERE run_id = ?1")?;
            for run_id in run_ids {
                let ids = stmt.query_map(params![run_id.as_str()], |row| row.get::<_, i64>(0))?;
                for id in ids {
                    id_set.insert(id?);
                }
            }
            let cache = self
                .key_cache
                .read()
                .map_err(|_| StorageError::LockPoisoned)?;
            id_set
                .into_iter()
                .filter_map(|id| cache.id_to_name.get(&id).map(|name| (id, name.clone())))
                .collect::<Vec<_>>()
        };
        pairs.sort_by(|a, b| a.1.cmp(&b.1));
        Ok(pairs)
    }

    fn intern_keys_in_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        keys: &BTreeSet<&str>,
    ) -> Result<HashMap<String, i64>, StorageError> {
        let mut resolved = HashMap::with_capacity(keys.len());
        let mut missing = Vec::new();
        {
            let cache = self
                .key_cache
                .read()
                .map_err(|_| StorageError::LockPoisoned)?;
            for &key in keys {
                if let Some(&id) = cache.name_to_id.get(key) {
                    resolved.insert(key.to_owned(), id);
                } else {
                    missing.push(key);
                }
            }
        }
        if missing.is_empty() {
            return Ok(resolved);
        }

        let mut insert_stmt =
            tx.prepare_cached("INSERT OR IGNORE INTO metric_keys (name) VALUES (?1)")?;
        let mut select_stmt = tx.prepare_cached("SELECT id FROM metric_keys WHERE name = ?1")?;

        let mut cache = self
            .key_cache
            .write()
            .map_err(|_| StorageError::LockPoisoned)?;
        for key in missing {
            insert_stmt.execute(params![key])?;
            let id: i64 = select_stmt.query_row(params![key], |row| row.get(0))?;
            cache.name_to_id.insert(key.to_owned(), id);
            cache.id_to_name.insert(id, key.to_owned());
            resolved.insert(key.to_owned(), id);
        }
        Ok(resolved)
    }
}

#[allow(clippy::too_many_arguments)]
fn insert_metric_steps_in_tx(
    tx: &rusqlite::Transaction<'_>,
    run_id: &RunId,
    steps: &[surprise_board_protocol::MetricStep],
    resolved_ids: &HashMap<String, i64>,
    max_step: &mut Option<i64>,
    max_wall: &mut f64,
    max_env_steps: &mut i64,
    summary: &mut BTreeMap<String, f64>,
) -> Result<(usize, usize), StorageError> {
    let mut stmt = tx.prepare_cached(
        "INSERT OR REPLACE INTO metric_points
         (run_id, metric_id, step, wall_s, env_steps, value)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    let mut accepted_points = 0usize;
    let mut accepted_steps = 0usize;

    for step in steps {
        let wall_s = step
            .wall_s
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(*max_wall);
        let env_steps_i64 = step
            .env_steps
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(*max_env_steps);

        let mut step_had_point = false;
        for (k, &val) in &step.values {
            if !val.is_finite() {
                continue;
            }
            let Some(&metric_id) = resolved_ids.get(k.as_str()) else {
                continue;
            };
            stmt.execute(params![
                run_id.as_str(),
                metric_id,
                step.step,
                wall_s,
                env_steps_i64,
                val
            ])?;
            accepted_points += 1;
            step_had_point = true;

            if max_step.is_none_or(|prev| step.step >= prev) {
                summary.insert(k.clone(), val);
            }
        }
        if step_had_point {
            accepted_steps += 1;
            if max_step.is_none_or(|prev| step.step >= prev) {
                *max_step = Some(step.step);
            }
            if wall_s > *max_wall {
                *max_wall = wall_s;
            }
            if env_steps_i64 > *max_env_steps {
                *max_env_steps = env_steps_i64;
            }
        }
    }
    Ok((accepted_steps, accepted_points))
}

#[allow(clippy::too_many_arguments)]
fn project_eval_metrics_in_tx(
    tx: &rusqlite::Transaction<'_>,
    run_id: &RunId,
    step: i64,
    wall_s: f64,
    env_steps_i64: i64,
    prefixed: &[(String, f64)],
    resolved: &HashMap<String, i64>,
    summary: &mut BTreeMap<String, f64>,
) -> Result<(), StorageError> {
    let mut stmt = tx.prepare_cached(
        "INSERT OR REPLACE INTO metric_points
         (run_id, metric_id, step, wall_s, env_steps, value)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for (full_key, val) in prefixed {
        if let Some(&metric_id) = resolved.get(full_key.as_str()) {
            stmt.execute(params![
                run_id.as_str(),
                metric_id,
                step,
                wall_s,
                env_steps_i64,
                *val
            ])?;
            summary.insert(full_key.clone(), *val);
        }
    }
    Ok(())
}

fn load_series_for_run(
    stmt: &mut rusqlite::CachedStatement<'_>,
    run_id: &RunId,
    metric_id: i64,
    after_step: i64,
    x_axis: XAxis,
    max_points: usize,
) -> Result<Option<SeriesData>, StorageError> {
    let mut raw_points: Vec<SamplePoint> = Vec::new();
    let rows = stmt.query_map(params![run_id.as_str(), metric_id, after_step], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, f64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, f64>(3)?,
        ))
    })?;
    for row in rows {
        let (step, wall_s, env_steps, value) = row?;
        let x = match x_axis {
            XAxis::WallClock => wall_s,
            XAxis::EnvSteps => env_steps as f64,
            XAxis::Step | _ => step as f64,
        };
        raw_points.push(SamplePoint { x, y: value, step });
    }
    if raw_points.is_empty() {
        return Ok(None);
    }
    let total_points = raw_points.len();
    let downsampled = max_points > 0 && total_points > max_points;
    let final_points = if downsampled {
        lttb_downsample(&raw_points, max_points)
    } else {
        raw_points
    };
    let mut x = Vec::with_capacity(final_points.len());
    let mut y = Vec::with_capacity(final_points.len());
    let mut steps = Vec::with_capacity(final_points.len());
    for pt in final_points {
        x.push(pt.x);
        y.push(pt.y);
        steps.push(pt.step);
    }
    Ok(Some(SeriesData {
        x,
        y,
        steps,
        total_points,
        downsampled,
    }))
}

fn configure_writer_connection(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA cache_size = -32768;
         PRAGMA mmap_size = 134217728;
         PRAGMA temp_store = MEMORY;",
    )
}

fn run_migrations(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS runs (
            run_id            TEXT PRIMARY KEY,
            project           TEXT NOT NULL,
            name              TEXT NOT NULL,
            group_name        TEXT,
            notes             TEXT,
            tags_json         TEXT NOT NULL DEFAULT '[]',
            state             TEXT NOT NULL DEFAULT 'running',
            host              TEXT,
            color             TEXT,
            config_json       TEXT NOT NULL DEFAULT '{}',
            summary_json      TEXT NOT NULL DEFAULT '{}',
            created_at        INTEGER NOT NULL,
            updated_at        INTEGER NOT NULL,
            last_heartbeat_at INTEGER NOT NULL,
            last_step         INTEGER,
            last_wall_s       REAL NOT NULL DEFAULT 0.0,
            last_env_steps    INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_runs_project_updated
            ON runs(project, updated_at DESC);

        CREATE TABLE IF NOT EXISTS metric_keys (
            id   INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE
        );

        CREATE TABLE IF NOT EXISTS metric_points (
            run_id    TEXT NOT NULL,
            metric_id INTEGER NOT NULL,
            step      INTEGER NOT NULL,
            wall_s    REAL NOT NULL,
            env_steps INTEGER NOT NULL,
            value     REAL NOT NULL,
            PRIMARY KEY (run_id, metric_id, step)
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS eval_records (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id       TEXT NOT NULL,
            step         INTEGER NOT NULL,
            wall_s       REAL NOT NULL DEFAULT 0.0,
            env_steps    INTEGER NOT NULL DEFAULT 0,
            metrics_json TEXT NOT NULL,
            details_json TEXT,
            created_at   INTEGER NOT NULL,
            UNIQUE(run_id, step)
        );
        CREATE INDEX IF NOT EXISTS idx_eval_run_step ON eval_records(run_id, step);

        CREATE TABLE IF NOT EXISTS media_records (
            id         TEXT PRIMARY KEY,
            run_id     TEXT NOT NULL,
            name       TEXT NOT NULL,
            kind       TEXT NOT NULL,
            mime_type  TEXT NOT NULL,
            step       INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            rel_path   TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_run_step ON media_records(run_id, step);",
    )?;
    let _ = conn.execute("ALTER TABLE runs ADD COLUMN color TEXT", []);
    let missing: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT run_id FROM runs WHERE color IS NULL ORDER BY created_at ASC")?;
        stmt.query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?
    };
    for (idx, run_id) in missing.into_iter().enumerate() {
        let c = DEFAULT_PALETTE[idx % DEFAULT_PALETTE.len()];
        conn.execute(
            "UPDATE runs SET color = ?2 WHERE run_id = ?1",
            params![run_id, c],
        )?;
    }
    Ok(())
}

fn validate_color(raw: &str) -> Result<String, StorageError> {
    let trimmed = raw.trim();
    let hex = trimmed
        .strip_prefix('#')
        .ok_or_else(|| StorageError::InvalidInput("color must be #RRGGBB hex".into()))?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StorageError::InvalidInput(
            "color must be #RRGGBB hex".into(),
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn load_key_cache(conn: &Connection) -> Result<KeyCache, rusqlite::Error> {
    let mut stmt = conn.prepare("SELECT id, name FROM metric_keys")?;
    let mut cache = KeyCache::default();
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (id, name) = row?;
        cache.id_to_name.insert(id, name.clone());
        cache.name_to_id.insert(name, id);
    }
    Ok(cache)
}

fn parse_run_summary_row(row: &rusqlite::Row<'_>) -> Result<RunSummary, rusqlite::Error> {
    let run_id_raw: String = row.get(0)?;
    let project_raw: String = row.get(1)?;
    let tags_raw: String = row.get(5)?;
    let state_raw: String = row.get(6)?;
    let env_steps_i64: i64 = row.get(14)?;
    let config_raw: String = row.get(15)?;
    let summary_raw: String = row.get(16)?;
    let media_count_i64: i64 = row.get(17)?;
    let eval_count_i64: i64 = row.get(18)?;

    let run_id = RunId::parse(&run_id_raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let project = ProjectName::parse(&project_raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(e))
    })?;

    Ok(RunSummary {
        run_id,
        project,
        name: row.get(2)?,
        group: row.get(3)?,
        notes: row.get(4)?,
        tags: serde_json::from_str(&tags_raw).unwrap_or_default(),
        state: RunState::from_str(&state_raw).unwrap_or(RunState::Running),
        host: row.get(7)?,
        color: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        last_heartbeat_at: row.get(11)?,
        last_step: row.get(12)?,
        last_wall_s: row.get(13)?,
        last_env_steps: u64::try_from(env_steps_i64).unwrap_or(0),
        config: serde_json::from_str(&config_raw)
            .unwrap_or_else(|_| Value::Object(serde_json::Map::new())),
        summary: serde_json::from_str(&summary_raw).unwrap_or_default(),
        media_count: usize::try_from(media_count_i64).unwrap_or(0),
        eval_count: usize::try_from(eval_count_i64).unwrap_or(0),
    })
}

fn merge_json(target: &mut Value, patch: &Value) {
    match (target, patch) {
        (Value::Object(dst), Value::Object(src)) => {
            for (k, v) in src {
                merge_json(dst.entry(k.clone()).or_insert(Value::Null), v);
            }
        }
        (dst, src) if !src.is_null() => {
            *dst = src.clone();
        }
        _ => {}
    }
}
