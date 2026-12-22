pub mod client;
pub mod env;
pub mod error;
pub mod run;

pub use error::{Error, Result};
pub use run::{InitBuilder, Run, RunInfo, RunMode, WorkerConfig};
pub use surprise_board_protocol::{
    ApiToken, MediaKind, MediaRecord, MetricKey, ProjectName, RunId, RunState, ServerUrl,
};

#[must_use]
pub fn init(project: impl Into<String>) -> InitBuilder {
    InitBuilder::new(project)
}
