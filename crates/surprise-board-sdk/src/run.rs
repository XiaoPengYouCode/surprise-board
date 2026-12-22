use crate::client::ApiClient;
use crate::env::{env_or_dotenv, load_dotenv};
use crate::error::{Error, Result};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender, TrySendError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use surprise_board_protocol::{
    ApiToken, CreateRunRequest, HeartbeatRequest, IngestEvalRequest, IngestMetricsRequest,
    MediaKind, MediaRecord, MetricStep, ProjectName, RunId, RunState, ServerUrl, UpdateRunRequest,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum RunMode {
    Cloud,
    Offline,
    Disabled,
}

impl RunMode {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cloud" | "online" => Some(Self::Cloud),
            "offline" | "local" => Some(Self::Offline),
            "disabled" | "off" | "none" => Some(Self::Disabled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct WorkerConfig {
    pub queue_capacity: usize,
    pub max_batch_steps: usize,
    pub flush_interval: Duration,
    pub heartbeat_interval: Duration,
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            queue_capacity: 2048,
            max_batch_steps: 64,
            flush_interval: Duration::from_millis(500),
            heartbeat_interval: Duration::from_secs(30),
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunInfo {
    pub run_id: RunId,
    pub project: ProjectName,
    pub experiment_name: String,
    pub mode: RunMode,
    pub web_url: Option<String>,
    pub resumed: bool,
}

#[derive(Debug, Clone)]
pub struct InitBuilder {
    project: String,
    run_id: Option<String>,
    experiment_name: Option<String>,
    group: Option<String>,
    notes: Option<String>,
    tags: Vec<String>,
    config: Value,
    host: Option<String>,
    color: Option<String>,
    mode: Option<RunMode>,
    server_url: Option<String>,
    token: Option<String>,
    log_dir: Option<PathBuf>,
    worker: WorkerConfig,
}

impl InitBuilder {
    #[must_use]
    pub fn new(project: impl Into<String>) -> Self {
        Self {
            project: project.into(),
            run_id: None,
            experiment_name: None,
            group: None,
            notes: None,
            tags: Vec::new(),
            config: Value::Object(serde_json::Map::new()),
            host: None,
            color: None,
            mode: None,
            server_url: None,
            token: None,
            log_dir: None,
            worker: WorkerConfig::default(),
        }
    }

    #[must_use]
    pub fn run_id(mut self, run_id: impl Into<String>) -> Self {
        self.run_id = Some(run_id.into());
        self
    }

    #[must_use]
    pub fn experiment_name(mut self, name: impl Into<String>) -> Self {
        self.experiment_name = Some(name.into());
        self
    }

    #[must_use]
    pub fn group(mut self, group: impl Into<String>) -> Self {
        self.group = Some(group.into());
        self
    }

    #[must_use]
    pub fn notes(mut self, notes: impl Into<String>) -> Self {
        self.notes = Some(notes.into());
        self
    }

    #[must_use]
    pub fn tags<I, S>(mut self, tags: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.tags = tags.into_iter().map(Into::into).collect();
        self
    }

    #[must_use]
    pub fn config(mut self, config: Value) -> Self {
        self.config = config;
        self
    }

    #[must_use]
    pub fn host(mut self, host: impl Into<String>) -> Self {
        self.host = Some(host.into());
        self
    }

    #[must_use]
    pub fn color(mut self, color: impl Into<String>) -> Self {
        self.color = Some(color.into());
        self
    }

    #[must_use]
    pub fn mode(mut self, mode: RunMode) -> Self {
        self.mode = Some(mode);
        self
    }

    #[must_use]
    pub fn server_url(mut self, url: impl Into<String>) -> Self {
        self.server_url = Some(url.into());
        self
    }

    #[must_use]
    pub fn token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }

    #[must_use]
    pub fn log_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.log_dir = Some(dir.into());
        self
    }

    #[must_use]
    pub fn worker_config(mut self, worker: WorkerConfig) -> Self {
        self.worker = worker;
        self
    }

    pub fn start(mut self) -> Result<Run> {
        let dotenv = load_dotenv();
        let mode = self
            .mode
            .or_else(|| {
                env_or_dotenv("SURPRISE_BOARD_MODE", &dotenv).and_then(|s| RunMode::parse(&s))
            })
            .unwrap_or(RunMode::Cloud);

        let project_str = if self.project.trim().is_empty() {
            env_or_dotenv("SURPRISE_BOARD_PROJECT", &dotenv)
                .ok_or(Error::MissingConfig("project / SURPRISE_BOARD_PROJECT"))?
        } else {
            std::mem::take(&mut self.project)
        };
        let project = ProjectName::parse(project_str)?;

        let experiment_name = self
            .experiment_name
            .take()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "run-{}",
                    ulid::Ulid::new().to_string()[..8].to_ascii_lowercase()
                )
            });

        let requested_run_id = self
            .run_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(RunId::parse)
            .transpose()?;

        match mode {
            RunMode::Disabled => Ok(Self::start_disabled(
                project,
                experiment_name,
                requested_run_id,
            )),
            RunMode::Offline => self.start_offline(project, experiment_name, requested_run_id),
            RunMode::Cloud => {
                self.start_cloud(&dotenv, &project, &experiment_name, requested_run_id)
            }
        }
    }

    fn start_disabled(
        project: ProjectName,
        experiment_name: String,
        requested_run_id: Option<RunId>,
    ) -> Run {
        let run_id = requested_run_id.unwrap_or_else(generate_run_id);
        Run {
            info: RunInfo {
                run_id,
                project,
                experiment_name,
                mode: RunMode::Disabled,
                web_url: None,
                resumed: false,
            },
            started_at: Instant::now(),
            backend: RunBackend::Disabled,
            finished: AtomicBool::new(false),
            dropped_batches: AtomicU64::new(0),
        }
    }

    fn start_offline(
        self,
        project: ProjectName,
        experiment_name: String,
        requested_run_id: Option<RunId>,
    ) -> Result<Run> {
        let run_id = requested_run_id.unwrap_or_else(generate_run_id);
        let dir = self
            .log_dir
            .unwrap_or_else(|| PathBuf::from("surprise-board-offline").join(run_id.as_str()));
        std::fs::create_dir_all(&dir).map_err(|source| Error::Io {
            path: dir.clone(),
            source,
        })?;
        let meta_path = dir.join("run.json");
        let meta = serde_json::json!({
            "run_id": run_id,
            "project": project,
            "name": experiment_name,
            "group": self.group,
            "notes": self.notes,
            "tags": self.tags,
            "config": self.config,
        });
        std::fs::write(&meta_path, serde_json::to_vec_pretty(&meta)?).map_err(|source| {
            Error::Io {
                path: meta_path,
                source,
            }
        })?;
        let metrics_path = dir.join("metrics.jsonl");
        let metrics_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&metrics_path)
            .map_err(|source| Error::Io {
                path: metrics_path,
                source,
            })?;
        let evals_path = dir.join("evals.jsonl");
        let evals_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&evals_path)
            .map_err(|source| Error::Io {
                path: evals_path,
                source,
            })?;

        Ok(Run {
            info: RunInfo {
                run_id,
                project,
                experiment_name,
                mode: RunMode::Offline,
                web_url: None,
                resumed: false,
            },
            started_at: Instant::now(),
            backend: RunBackend::Offline(Mutex::new(OfflineWriter {
                metrics: BufWriter::new(metrics_file),
                evals: BufWriter::new(evals_file),
            })),
            finished: AtomicBool::new(false),
            dropped_batches: AtomicU64::new(0),
        })
    }

    fn start_cloud(
        self,
        dotenv: &BTreeMap<String, String>,
        project: &ProjectName,
        experiment_name: &str,
        requested_run_id: Option<RunId>,
    ) -> Result<Run> {
        let raw_url = self
            .server_url
            .or_else(|| env_or_dotenv("SURPRISE_BOARD_URL", dotenv))
            .ok_or(Error::MissingConfig("SURPRISE_BOARD_URL"))?;
        let raw_token = self
            .token
            .or_else(|| env_or_dotenv("SURPRISE_BOARD_TOKEN", dotenv))
            .ok_or(Error::MissingConfig("SURPRISE_BOARD_TOKEN"))?;

        let server_url = ServerUrl::parse(raw_url)?;
        let api_token = ApiToken::parse(raw_token)?;
        let client = ApiClient::new(server_url.clone(), api_token);

        let host = self.host.or_else(detect_hostname);
        let created = client.create_run(&CreateRunRequest {
            project: project.clone(),
            run_id: requested_run_id,
            name: experiment_name.to_owned(),
            group: self.group,
            notes: self.notes,
            tags: self.tags,
            config: self.config,
            host,
            color: self.color,
        })?;

        let web_url = Some(format!(
            "{}/?run={}",
            server_url.as_str(),
            created.run_id.as_str()
        ));
        let (tx, rx) = mpsc::sync_channel::<WorkerMsg>(self.worker.queue_capacity.max(16));
        let worker_client = client.clone();
        let worker_run_id = created.run_id.clone();
        let worker_cfg = self.worker;
        let handle = thread::Builder::new()
            .name(format!("sb-worker-{}", created.run_id.as_str()))
            .spawn(move || {
                run_worker_loop(&worker_client, &worker_run_id, worker_cfg, &rx);
            })
            .map_err(|source| Error::Io {
                path: PathBuf::from("<worker-thread>"),
                source,
            })?;

        Ok(Run {
            info: RunInfo {
                run_id: created.run_id,
                project: created.project,
                experiment_name: created.name,
                mode: RunMode::Cloud,
                web_url,
                resumed: created.resumed,
            },
            started_at: Instant::now(),
            backend: RunBackend::Cloud {
                client,
                tx,
                worker: Mutex::new(Some(handle)),
            },
            finished: AtomicBool::new(false),
            dropped_batches: AtomicU64::new(0),
        })
    }
}

#[derive(Debug)]
struct OfflineWriter {
    metrics: BufWriter<File>,
    evals: BufWriter<File>,
}

enum WorkerMsg {
    Metric(MetricStep),
    Eval(IngestEvalRequest),
    Update(UpdateRunRequest),
    Flush(mpsc::Sender<()>),
    Finish(RunState),
}

#[derive(Debug)]
enum RunBackend {
    Disabled,
    Offline(Mutex<OfflineWriter>),
    Cloud {
        client: ApiClient,
        tx: SyncSender<WorkerMsg>,
        worker: Mutex<Option<JoinHandle<()>>>,
    },
}

#[derive(Debug)]
pub struct Run {
    info: RunInfo,
    started_at: Instant,
    backend: RunBackend,
    finished: AtomicBool,
    dropped_batches: AtomicU64,
}

impl Run {
    #[must_use]
    pub const fn info(&self) -> &RunInfo {
        &self.info
    }

    #[must_use]
    pub fn web_url(&self) -> Option<&str> {
        self.info.web_url.as_deref()
    }

    #[must_use]
    pub fn dropped_batches(&self) -> u64 {
        self.dropped_batches.load(Ordering::Relaxed)
    }

    pub fn log<I, K>(&self, step: i64, metrics: I) -> Result<()>
    where
        I: IntoIterator<Item = (K, f64)>,
        K: Into<String>,
    {
        self.log_step_opt(
            step,
            Some(self.started_at.elapsed().as_secs_f64()),
            None,
            metrics,
        )
    }

    pub fn log_step<I, K>(&self, step: i64, wall_s: f64, env_steps: u64, metrics: I) -> Result<()>
    where
        I: IntoIterator<Item = (K, f64)>,
        K: Into<String>,
    {
        self.log_step_opt(step, Some(wall_s), Some(env_steps), metrics)
    }

    pub fn log_step_opt<I, K>(
        &self,
        step: i64,
        wall_s: Option<f64>,
        env_steps: Option<u64>,
        metrics: I,
    ) -> Result<()>
    where
        I: IntoIterator<Item = (K, f64)>,
        K: Into<String>,
    {
        let mut values = BTreeMap::new();
        for (k, v) in metrics {
            if v.is_finite() {
                values.insert(k.into(), v);
            }
        }
        if values.is_empty() {
            return Ok(());
        }
        let payload = MetricStep {
            step,
            wall_s,
            env_steps,
            values,
        };
        match &self.backend {
            RunBackend::Disabled => Ok(()),
            RunBackend::Offline(writer) => {
                if let Ok(mut guard) = writer.lock() {
                    let line = serde_json::to_string(&payload)?;
                    let _ = writeln!(guard.metrics, "{line}");
                }
                Ok(())
            }
            RunBackend::Cloud { tx, .. } => match tx.try_send(WorkerMsg::Metric(payload)) {
                Ok(()) => Ok(()),
                Err(TrySendError::Full(_)) => {
                    let dropped = self.dropped_batches.fetch_add(1, Ordering::Relaxed) + 1;
                    if dropped == 1 || dropped.is_multiple_of(100) {
                        eprintln!(
                            "surprise-board-sdk warning: queue full, dropped {dropped} metric step(s)"
                        );
                    }
                    Err(Error::QueueFull)
                }
                Err(TrySendError::Disconnected(_)) => Err(Error::WorkerClosed),
            },
        }
    }

    pub fn log_eval<I, K>(&self, step: i64, metrics: I, details: Option<Value>) -> Result<()>
    where
        I: IntoIterator<Item = (K, f64)>,
        K: Into<String>,
    {
        self.log_eval_with_meta(
            step,
            Some(self.started_at.elapsed().as_secs_f64()),
            None,
            metrics,
            details,
        )
    }

    pub fn log_eval_with_meta<I, K>(
        &self,
        step: i64,
        wall_s: Option<f64>,
        env_steps: Option<u64>,
        metrics: I,
        details: Option<Value>,
    ) -> Result<()>
    where
        I: IntoIterator<Item = (K, f64)>,
        K: Into<String>,
    {
        let clean: BTreeMap<String, f64> = metrics
            .into_iter()
            .filter(|(_, v)| v.is_finite())
            .map(|(k, v)| (k.into(), v))
            .collect();
        if clean.is_empty() {
            return Ok(());
        }
        let req = IngestEvalRequest {
            step,
            wall_s,
            env_steps,
            metrics: clean,
            details,
        };
        match &self.backend {
            RunBackend::Disabled => Ok(()),
            RunBackend::Offline(writer) => {
                if let Ok(mut guard) = writer.lock() {
                    let line = serde_json::to_string(&req)?;
                    let _ = writeln!(guard.evals, "{line}");
                }
                Ok(())
            }
            RunBackend::Cloud { tx, .. } => match tx.try_send(WorkerMsg::Eval(req)) {
                Ok(()) => Ok(()),
                Err(TrySendError::Full(_)) => Err(Error::QueueFull),
                Err(TrySendError::Disconnected(_)) => Err(Error::WorkerClosed),
            },
        }
    }

    pub fn update_config(&self, config_patch: Value) -> Result<()> {
        let req = UpdateRunRequest {
            config: Some(config_patch),
            ..Default::default()
        };
        match &self.backend {
            RunBackend::Disabled | RunBackend::Offline(_) => Ok(()),
            RunBackend::Cloud { tx, .. } => {
                tx.try_send(WorkerMsg::Update(req)).map_err(|e| match e {
                    TrySendError::Full(_) => Error::QueueFull,
                    TrySendError::Disconnected(_) => Error::WorkerClosed,
                })
            }
        }
    }

    pub fn upload_media(
        &self,
        name: &str,
        step: i64,
        kind: MediaKind,
        file_path: impl AsRef<Path>,
    ) -> Result<MediaRecord> {
        match &self.backend {
            RunBackend::Cloud { client, .. } => {
                client.upload_media(&self.info.run_id, name, step, kind, file_path.as_ref())
            }
            RunBackend::Offline(_) => Err(Error::UnsupportedInMode("offline")),
            RunBackend::Disabled => Err(Error::UnsupportedInMode("disabled")),
        }
    }

    pub fn flush(&self) -> Result<()> {
        match &self.backend {
            RunBackend::Disabled => Ok(()),
            RunBackend::Offline(writer) => {
                if let Ok(mut guard) = writer.lock() {
                    let _ = guard.metrics.flush();
                    let _ = guard.evals.flush();
                }
                Ok(())
            }
            RunBackend::Cloud { tx, .. } => {
                let (ack_tx, ack_rx) = mpsc::channel();
                tx.send(WorkerMsg::Flush(ack_tx))
                    .map_err(|_| Error::WorkerClosed)?;
                let _ = ack_rx.recv_timeout(Duration::from_secs(15));
                Ok(())
            }
        }
    }

    pub fn finish(&self, state: RunState) -> Result<()> {
        if self.finished.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        match &self.backend {
            RunBackend::Disabled => Ok(()),
            RunBackend::Offline(writer) => {
                if let Ok(mut guard) = writer.lock() {
                    let _ = guard.metrics.flush();
                    let _ = guard.evals.flush();
                }
                Ok(())
            }
            RunBackend::Cloud { tx, worker, .. } => {
                let _ = tx.send(WorkerMsg::Finish(state));
                if let Ok(mut guard) = worker.lock()
                    && let Some(handle) = guard.take()
                {
                    let _ = handle.join();
                }
                Ok(())
            }
        }
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.finish(RunState::Finished);
    }
}

fn run_worker_loop(
    client: &ApiClient,
    run_id: &RunId,
    cfg: WorkerConfig,
    rx: &mpsc::Receiver<WorkerMsg>,
) {
    let mut batch: Vec<MetricStep> = Vec::with_capacity(cfg.max_batch_steps);
    let mut last_flush = Instant::now();
    let mut last_heartbeat = Instant::now();

    let flush_batch = |batch: &mut Vec<MetricStep>| {
        if batch.is_empty() {
            return;
        }
        let steps = std::mem::take(batch);
        if let Err(err) = client.ingest_metrics(run_id, &IngestMetricsRequest { steps }) {
            eprintln!("surprise-board-sdk warning: failed uploading metric batch: {err}");
        }
    };

    loop {
        let timeout = cfg
            .flush_interval
            .saturating_sub(last_flush.elapsed())
            .min(Duration::from_millis(250));
        match rx.recv_timeout(timeout) {
            Ok(WorkerMsg::Metric(step)) => {
                batch.push(step);
                if batch.len() >= cfg.max_batch_steps || last_flush.elapsed() >= cfg.flush_interval
                {
                    flush_batch(&mut batch);
                    last_flush = Instant::now();
                    last_heartbeat = Instant::now();
                }
            }
            Ok(WorkerMsg::Eval(eval_req)) => {
                flush_batch(&mut batch);
                last_flush = Instant::now();
                if let Err(err) = client.ingest_eval(run_id, &eval_req) {
                    eprintln!("surprise-board-sdk warning: failed uploading eval: {err}");
                }
            }
            Ok(WorkerMsg::Update(update_req)) => {
                if let Err(err) = client.update_run(run_id, &update_req) {
                    eprintln!("surprise-board-sdk warning: failed updating run: {err}");
                }
            }
            Ok(WorkerMsg::Flush(ack)) => {
                flush_batch(&mut batch);
                last_flush = Instant::now();
                let _ = ack.send(());
            }
            Ok(WorkerMsg::Finish(final_state)) => {
                while let Ok(msg) = rx.try_recv() {
                    match msg {
                        WorkerMsg::Metric(step) => batch.push(step),
                        WorkerMsg::Eval(ev) => {
                            flush_batch(&mut batch);
                            let _ = client.ingest_eval(run_id, &ev);
                        }
                        WorkerMsg::Update(up) => {
                            let _ = client.update_run(run_id, &up);
                        }
                        WorkerMsg::Flush(ack) => {
                            flush_batch(&mut batch);
                            let _ = ack.send(());
                        }
                        WorkerMsg::Finish(_) => {}
                    }
                }
                flush_batch(&mut batch);
                if let Err(err) = client.heartbeat(
                    run_id,
                    &HeartbeatRequest {
                        state: Some(final_state),
                    },
                ) {
                    eprintln!("surprise-board-sdk warning: failed sending final state: {err}");
                }
                break;
            }
            Err(RecvTimeoutError::Timeout) => {
                if !batch.is_empty() && last_flush.elapsed() >= cfg.flush_interval {
                    flush_batch(&mut batch);
                    last_flush = Instant::now();
                    last_heartbeat = Instant::now();
                } else if last_heartbeat.elapsed() >= cfg.heartbeat_interval {
                    if let Err(err) = client.heartbeat(run_id, &HeartbeatRequest { state: None }) {
                        eprintln!("surprise-board-sdk warning: heartbeat failed: {err}");
                    }
                    last_heartbeat = Instant::now();
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                flush_batch(&mut batch);
                break;
            }
        }
    }
}

fn generate_run_id() -> RunId {
    let raw = ulid::Ulid::new().to_string().to_ascii_lowercase();
    RunId::parse(raw).expect("ULID string is always valid ASCII alphanumeric <= 64 bytes")
}

fn detect_hostname() -> Option<String> {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}
