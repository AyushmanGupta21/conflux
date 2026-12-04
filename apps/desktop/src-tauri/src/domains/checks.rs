//! Request validation helpers shared by the coordination, verification, policy, provenance
//! and brain domains: each zod refinement in `packages/ipc/src/channels.ts` becomes one of
//! these explicit checks returning `INVALID_PAYLOAD`.

use rusqlite::OptionalExtension;

use crate::db::Db;
use crate::error::{IpcError, IpcResult};

pub fn required(field: &str, value: &str) -> IpcResult<()> {
    if value.is_empty() {
        return Err(IpcError::invalid(format!("{field} must not be empty.")));
    }
    Ok(())
}

pub fn one_of(field: &str, value: &str, allowed: &[&str]) -> IpcResult<()> {
    if !allowed.contains(&value) {
        return Err(IpcError::invalid(format!("{field} must be one of: {}.", allowed.join(", "))));
    }
    Ok(())
}

pub fn opt_one_of(field: &str, value: &Option<String>, allowed: &[&str]) -> IpcResult<()> {
    value.as_deref().map_or(Ok(()), |v| one_of(field, v, allowed))
}

/// `z.number().int()` with optional inclusive bounds.
pub fn int_in(field: &str, value: f64, min: Option<f64>, max: Option<f64>) -> IpcResult<i64> {
    if !value.is_finite() || value.fract() != 0.0 {
        return Err(IpcError::invalid(format!("{field} must be an integer.")));
    }
    if min.is_some_and(|m| value < m) || max.is_some_and(|m| value > m) {
        let range = match (min, max) {
            (Some(a), Some(b)) => format!("between {a} and {b}"),
            (Some(a), None) => format!("at least {a}"),
            (None, Some(b)) => format!("at most {b}"),
            (None, None) => unreachable!(),
        };
        return Err(IpcError::invalid(format!("{field} must be {range}.")));
    }
    Ok(value as i64)
}

/// The project a workspace belongs to; falls back to the workspace id like the TS repositories.
pub fn project_id_for_workspace(db: &Db, workspace_id: &str) -> rusqlite::Result<String> {
    let found: Option<String> = db.with(|c| {
        c.query_row("SELECT project_id FROM project_workspaces WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
            .optional()
    })?;
    Ok(found.unwrap_or_else(|| workspace_id.to_string()))
}

/// Parses a stored JSON column, falling back to `fallback` on corrupt data.
pub fn parse_json_or(raw: &str, fallback: serde_json::Value) -> serde_json::Value {
    serde_json::from_str(raw).unwrap_or(fallback)
}

pub fn parse_string_list(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// A JSON object column (`z.record(z.unknown())`); anything else becomes `{}`.
pub fn parse_object(raw: &str) -> serde_json::Value {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(v @ serde_json::Value::Object(_)) => v,
        _ => serde_json::Value::Object(Default::default()),
    }
}

/// Truncates to at most `max` characters (JS `slice(0, max)` on BMP text).
pub fn truncate_chars(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// Last `n` characters.
pub fn tail_chars(s: &str, n: usize) -> &str {
    if n == 0 {
        return "";
    }
    let count = s.chars().count();
    if count <= n {
        return s;
    }
    match s.char_indices().nth(count - n) {
        Some((i, _)) => &s[i..],
        None => s,
    }
}

#[cfg(test)]
pub mod testing {
    use crate::db::Db;

    /// Seeds project `p1`, workspace `ws1` (at `path`), agent `agent-1`, task `task-1`
    /// and run `run-1`, which the coordination/approval foreign keys require.
    pub fn seed(db: &Db, path: &str) {
        db.with(|c| {
            c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p1', 'local', 'P', 0)", [])?;
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at)
                 VALUES ('ws1', 'p1', ?1, 'ws', 0, 0)",
                [path],
            )?;
            c.execute("INSERT INTO agents (agent_id, project_id, name, role, created_at, updated_at) VALUES ('agent-1', 'p1', 'Ada', 'builder', 0, 0)", [])?;
            c.execute("INSERT INTO agents (agent_id, project_id, name, role, created_at, updated_at) VALUES ('agent-2', 'p1', 'Bo', 'builder', 0, 0)", [])?;
            c.execute("INSERT INTO tasks (task_id, project_id, title, description, created_at, updated_at) VALUES ('task-1', 'p1', 'Fix login test', 'The login test fails', 0, 0)", [])?;
            c.execute("INSERT INTO agent_runs (run_id, agent_id, project_id, task_id, started_at) VALUES ('run-1', 'agent-1', 'p1', 'task-1', 0)", [])?;
            c.execute("INSERT INTO agent_runs (run_id, agent_id, project_id, task_id, started_at) VALUES ('run-2', 'agent-2', 'p1', 'task-1', 0)", [])
        })
        .unwrap();
    }

    pub fn temp_dir(prefix: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::fs::pathsafe::canonical(&dir).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integer_checks() {
        assert_eq!(int_in("limit", 5.0, Some(1.0), None).unwrap(), 5);
        assert!(int_in("limit", 0.0, Some(1.0), None).is_err());
        assert!(int_in("limit", 1.5, None, None).is_err());
    }

    #[test]
    fn char_slicing() {
        assert_eq!(truncate_chars("héllo", 2), "hé");
        assert_eq!(truncate_chars("hi", 10), "hi");
        assert_eq!(tail_chars("héllo", 3), "llo");
        assert_eq!(tail_chars("hi", 0), "");
    }
}
