//! Local SQLite store (port of `database/connection.ts` + `migrationRunner.ts`).
//! One connection behind a mutex: WAL, FULL sync, foreign keys, integrity check at open,
//! and a corrupt file is quarantined and replaced instead of blocking start-up.

use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension};

/// Migrations shared with the former Electron app; ids are permanent once shipped.
pub const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_init", include_str!("../../migrations/0001_init.sql")),
    ("0002_editor_state", include_str!("../../migrations/0002_editor_state.sql")),
    ("0003_agents_and_verification", include_str!("../../migrations/0003_agents_and_verification.sql")),
    ("0004_terminal_state", include_str!("../../migrations/0004_terminal_state.sql")),
    ("0005_coordination", include_str!("../../migrations/0005_coordination.sql")),
    ("0006_policy_approvals", include_str!("../../migrations/0006_policy_approvals.sql")),
    ("0007_project_brain", include_str!("../../migrations/0007_project_brain.sql")),
    ("0008_change_provenance", include_str!("../../migrations/0008_change_provenance.sql")),
    ("0009_verification_maturity", include_str!("../../migrations/0009_verification_maturity.sql")),
    ("0010_git_maturity", include_str!("../../migrations/0010_git_maturity.sql")),
    ("0011_remote_git_integrations", include_str!("../../migrations/0011_remote_git_integrations.sql")),
    ("0012_issue_tracking", include_str!("../../migrations/0012_issue_tracking.sql")),
    ("0013_ci_integrations", include_str!("../../migrations/0013_ci_integrations.sql")),
    ("0014_observability_integrations", include_str!("../../migrations/0014_observability_integrations.sql")),
    ("0015_communication_integrations", include_str!("../../migrations/0015_communication_integrations.sql")),
    ("0016_deployment_integrations", include_str!("../../migrations/0016_deployment_integrations.sql")),
    ("0017_mcp_integrations", include_str!("../../migrations/0017_mcp_integrations.sql")),
    ("0018_remote_agents", include_str!("../../migrations/0018_remote_agents.sql")),
    ("0019_execution_placement", include_str!("../../migrations/0019_execution_placement.sql")),
    ("0020_agent_resource_management", include_str!("../../migrations/0020_agent_resource_management.sql")),
    ("0021_agent_recovery", include_str!("../../migrations/0021_agent_recovery.sql")),
    ("0022_offline_sync", include_str!("../../migrations/0022_offline_sync.sql")),
    ("0023_audit_events", include_str!("../../migrations/0023_audit_events.sql")),
    ("0024_cloud_sync", include_str!("../../migrations/0024_cloud_sync.sql")),
    ("0025_collab_docs", include_str!("../../migrations/0025_collab_docs.sql")),
    ("0026_team_changesets", include_str!("../../migrations/0026_team_changesets.sql")),
    ("0027_agent_sessions", include_str!("../../migrations/0027_agent_sessions.sql")),
];

pub struct Db {
    conn: Mutex<Connection>,
    pub path: PathBuf,
}

impl Db {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = match open_checked(path) {
            Ok(c) => c,
            Err(e) => {
                log::error!("database open failed ({e}); quarantining the file");
                if path.exists() {
                    let stamp = chrono::Utc::now().timestamp_millis();
                    let quarantine = path.with_extension(format!("sqlite.corrupt-{stamp}"));
                    std::fs::rename(path, &quarantine)?;
                }
                open_checked(path)?
            }
        };
        migrate(&conn)?;
        Ok(Self { conn: Mutex::new(conn), path: path.to_path_buf() })
    }

    /// In-memory database for tests.
    pub fn memory() -> anyhow::Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        migrate(&conn)?;
        Ok(Self { conn: Mutex::new(conn), path: PathBuf::from(":memory:") })
    }

    /// Runs `f` with the connection. Keep work short: the lock is shared app-wide.
    pub fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        f(&self.conn.lock())
    }

    /// Runs `f` inside a transaction that commits on `Ok` and rolls back otherwise.
    pub fn tx<T>(&self, f: impl FnOnce(&rusqlite::Transaction<'_>) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }
}

fn open_checked(path: &Path) -> anyhow::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    )?;
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        anyhow::bail!("integrity_check reported: {integrity}");
    }
    Ok(conn)
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);")?;
    for (id, sql) in MIGRATIONS {
        let applied: Option<String> =
            conn.query_row("SELECT id FROM _migrations WHERE id = ?1", [id], |r| r.get(0)).optional()?;
        if applied.is_some() {
            continue;
        }
        conn.execute_batch("BEGIN")?;
        let result = conn.execute_batch(sql).and_then(|_| {
            conn.execute("INSERT INTO _migrations (id, applied_at) VALUES (?1, ?2)", rusqlite::params![id, now_ms()])
        });
        match result {
            Ok(_) => conn.execute_batch("COMMIT")?,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
        }
    }
    Ok(())
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_apply_cleanly_and_are_idempotent() {
        let db = Db::memory().unwrap();
        let n: i64 = db.with(|c| c.query_row("SELECT count(*) FROM _migrations", [], |r| r.get(0))).unwrap();
        assert_eq!(n as usize, MIGRATIONS.len());
        db.with(migrate).unwrap();
        let again: i64 = db.with(|c| c.query_row("SELECT count(*) FROM _migrations", [], |r| r.get(0))).unwrap();
        assert_eq!(again, n);
    }

    #[test]
    fn corrupt_file_is_quarantined() {
        let dir = std::env::temp_dir().join(format!("conflux-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("conflux.sqlite");
        std::fs::write(&file, b"definitely not sqlite").unwrap();
        let db = Db::open(&file).unwrap();
        let applied: i64 = db.with(|c| c.query_row("SELECT count(*) FROM _migrations", [], |r| r.get(0))).unwrap();
        assert!(applied > 0);
        let quarantined = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().contains("corrupt"))
            .count();
        assert_eq!(quarantined, 1);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }
}
