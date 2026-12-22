use crate::error::{Error, Result};
use flate2::Compression;
use flate2::write::GzEncoder;
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::fmt::Write as _;
use std::io::Write;
use std::path::Path;
use std::time::Duration;
use surprise_board_protocol::{
    ApiToken, CreateRunRequest, CreateRunResponse, HeartbeatRequest, HeartbeatResponse,
    IngestEvalRequest, IngestEvalResponse, IngestMetricsRequest, IngestMetricsResponse, MediaKind,
    MediaRecord, RunId, ServerUrl, UpdateRunRequest,
};

const GZIP_THRESHOLD_BYTES: usize = 512;

#[derive(Debug, Clone)]
pub struct ApiClient {
    agent: ureq::Agent,
    base_url: ServerUrl,
    token: ApiToken,
    max_retries: usize,
}

impl ApiClient {
    #[must_use]
    pub fn new(base_url: ServerUrl, token: ApiToken) -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .timeout_connect(Some(Duration::from_secs(6)))
            .http_status_as_error(false)
            .build();
        Self {
            agent: config.into(),
            base_url,
            token,
            max_retries: 4,
        }
    }

    #[must_use]
    pub fn with_max_retries(mut self, retries: usize) -> Self {
        self.max_retries = retries;
        self
    }

    #[must_use]
    pub const fn base_url(&self) -> &ServerUrl {
        &self.base_url
    }

    pub fn create_run(&self, req: &CreateRunRequest) -> Result<CreateRunResponse> {
        self.send_json("POST", "/api/v1/runs", req, false)
    }

    pub fn update_run(&self, run_id: &RunId, req: &UpdateRunRequest) -> Result<()> {
        let path = format!("/api/v1/runs/{}", run_id.as_str());
        let _: serde_json::Value = self.send_json("PATCH", &path, req, false)?;
        Ok(())
    }

    pub fn heartbeat(&self, run_id: &RunId, req: &HeartbeatRequest) -> Result<HeartbeatResponse> {
        let path = format!("/api/v1/runs/{}/heartbeat", run_id.as_str());
        self.send_json("POST", &path, req, false)
    }

    pub fn ingest_metrics(
        &self,
        run_id: &RunId,
        req: &IngestMetricsRequest,
    ) -> Result<IngestMetricsResponse> {
        let path = format!("/api/v1/runs/{}/metrics", run_id.as_str());
        self.send_json("POST", &path, req, true)
    }

    pub fn ingest_eval(
        &self,
        run_id: &RunId,
        req: &IngestEvalRequest,
    ) -> Result<IngestEvalResponse> {
        let path = format!("/api/v1/runs/{}/evals", run_id.as_str());
        self.send_json("POST", &path, req, true)
    }

    pub fn upload_media(
        &self,
        run_id: &RunId,
        name: &str,
        step: i64,
        kind: MediaKind,
        file_path: &Path,
    ) -> Result<MediaRecord> {
        let bytes = std::fs::read(file_path).map_err(|source| Error::Io {
            path: file_path.to_path_buf(),
            source,
        })?;
        let mime = mime_guess::from_path(name)
            .first_or_octet_stream()
            .essence_str()
            .to_owned();
        let encoded_name = percent_encode_query(name);
        let url = self.base_url.endpoint(&format!(
            "/api/v1/runs/{}/media?name={encoded_name}&step={step}&kind={}",
            run_id.as_str(),
            kind.as_str()
        ));
        let auth = format!("Bearer {}", self.token.expose());

        let resp = self
            .agent
            .post(&url)
            .header("Authorization", &auth)
            .header("Content-Type", &mime)
            .send(bytes.as_slice())
            .map_err(|e| Error::Http {
                method: "POST",
                url: url.clone(),
                status: None,
                message: e.to_string(),
            })?;
        let status = resp.status().as_u16();
        let text = resp.into_body().read_to_string().map_err(|e| Error::Http {
            method: "POST",
            url: url.clone(),
            status: Some(status),
            message: e.to_string(),
        })?;
        if !(200..300).contains(&status) {
            return Err(Error::Http {
                method: "POST",
                url,
                status: Some(status),
                message: text,
            });
        }
        Ok(serde_json::from_str(&text)?)
    }

    fn send_json<Req: Serialize, Resp: DeserializeOwned>(
        &self,
        method: &'static str,
        path: &str,
        payload: &Req,
        allow_gzip: bool,
    ) -> Result<Resp> {
        let raw_json = serde_json::to_vec(payload)?;
        let (body, is_gzip) = if allow_gzip && raw_json.len() >= GZIP_THRESHOLD_BYTES {
            match gzip_compress(&raw_json) {
                Ok(compressed) if compressed.len() < raw_json.len() => (compressed, true),
                _ => (raw_json, false),
            }
        } else {
            (raw_json, false)
        };

        let url = self.base_url.endpoint(path);
        let auth = format!("Bearer {}", self.token.expose());

        let mut attempt = 0usize;
        loop {
            let outcome = match method {
                "POST" => {
                    let mut req = self
                        .agent
                        .post(&url)
                        .header("Authorization", &auth)
                        .header("Content-Type", "application/json");
                    if is_gzip {
                        req = req.header("Content-Encoding", "gzip");
                    }
                    req.send(body.as_slice())
                }
                "PATCH" => {
                    let mut req = self
                        .agent
                        .patch(&url)
                        .header("Authorization", &auth)
                        .header("Content-Type", "application/json");
                    if is_gzip {
                        req = req.header("Content-Encoding", "gzip");
                    }
                    req.send(body.as_slice())
                }
                _ => {
                    return Err(Error::Http {
                        method,
                        url,
                        status: None,
                        message: "unsupported HTTP method".into(),
                    });
                }
            };

            match outcome {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let text = resp.into_body().read_to_string().map_err(|e| Error::Http {
                        method,
                        url: url.clone(),
                        status: Some(status),
                        message: e.to_string(),
                    })?;
                    if (200..300).contains(&status) {
                        return Ok(serde_json::from_str(&text)?);
                    }
                    let retryable = status == 429 || status >= 500;
                    if !retryable || attempt >= self.max_retries {
                        return Err(Error::Http {
                            method,
                            url,
                            status: Some(status),
                            message: text,
                        });
                    }
                }
                Err(err) => {
                    if attempt >= self.max_retries {
                        return Err(Error::Http {
                            method,
                            url,
                            status: None,
                            message: err.to_string(),
                        });
                    }
                }
            }

            let backoff_ms = 200u64.saturating_mul(1u64 << attempt.min(5));
            std::thread::sleep(Duration::from_millis(backoff_ms));
            attempt += 1;
        }
    }
}

fn gzip_compress(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes)?;
    encoder.finish()
}

fn percent_encode_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}
