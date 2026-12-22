use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[must_use]
pub fn load_dotenv() -> BTreeMap<String, String> {
    let Ok(cwd) = std::env::current_dir() else {
        return BTreeMap::new();
    };
    let Some(path) = find_dotenv(&cwd) else {
        return BTreeMap::new();
    };
    std::fs::read_to_string(path).map_or_default(|content| parse_dotenv_str(&content))
}

#[must_use]
pub fn env_or_dotenv(key: &str, dotenv: &BTreeMap<String, String>) -> Option<String> {
    std::env::var(key)
        .ok()
        .or_else(|| dotenv.get(key).cloned())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn find_dotenv(start: &Path) -> Option<PathBuf> {
    let mut dir = Some(start);
    while let Some(current) = dir {
        let candidate = current.join(".env");
        if candidate.is_file() {
            return Some(candidate);
        }
        dir = current.parent();
    }
    None
}

pub(crate) fn parse_dotenv_str(content: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map_or(line, str::trim_start);
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let val = v.trim();
        let val = if let Some(rest) = val.strip_prefix('"') {
            rest.split_once('"').map_or(val, |(inner, _)| inner)
        } else if let Some(rest) = val.strip_prefix('\'') {
            rest.split_once('\'').map_or(val, |(inner, _)| inner)
        } else if let Some(idx) = val.find(" #") {
            val[..idx].trim_end()
        } else {
            val
        };
        map.insert(key.to_owned(), val.to_owned());
    }
    map
}
