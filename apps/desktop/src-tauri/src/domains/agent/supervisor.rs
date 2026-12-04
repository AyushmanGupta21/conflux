//! Supervised agent commands (port of `agent/processSupervisor.ts`).
//!
//! Every command runs through `services::process::run`: an argument array (never a shell
//! string), no console window, the agent environment (`process::agent_env`, which strips
//! model-provider credentials and code-injection variables), a timeout and bounded output.
//! Cancellation is by dropping the future: the child is spawned with `kill_on_drop`, so a
//! stopped run, a timed-out command and app exit all kill it. The live count feeds the
//! update blocker and resource accounting.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use crate::services::process::{self, Output, Spec};

#[derive(Default)]
pub struct ProcessSupervisor {
    active: AtomicUsize,
}

struct ActiveGuard<'a>(&'a AtomicUsize);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl ProcessSupervisor {
    pub async fn run(&self, program: &str, args: &[String], cwd: &Path, timeout: Duration, max_output_bytes: usize) -> std::io::Result<Output> {
        self.active.fetch_add(1, Ordering::SeqCst);
        let _guard = ActiveGuard(&self.active);
        let mut spec = Spec::new(program, args).cwd(cwd).timeout(timeout).env(process::agent_env(&[]));
        spec.max_output_bytes = max_output_bytes;
        process::run(spec).await
    }

    /// Commands currently running.
    pub fn active_count(&self) -> usize {
        self.active.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slow() -> (String, Vec<String>) {
        if cfg!(windows) {
            ("powershell".into(), vec!["-NoProfile".into(), "-Command".into(), "Start-Sleep 20".into()])
        } else {
            ("sleep".into(), vec!["20".into()])
        }
    }

    #[tokio::test]
    async fn captures_output_and_exit_codes() {
        let sup = ProcessSupervisor::default();
        let dir = std::env::temp_dir();
        let out = sup.run("git", &["--version".to_string()], &dir, Duration::from_secs(20), 1024).await.unwrap();
        assert_eq!(out.code, Some(0));
        let out = sup.run("git", &["definitely-not-a-git-command".to_string()], &dir, Duration::from_secs(20), 1024).await.unwrap();
        assert_ne!(out.code, Some(0));
        assert!(!out.stderr.is_empty());
        assert_eq!(sup.active_count(), 0);
    }

    #[tokio::test]
    async fn cancelling_kills_the_child() {
        let sup = ProcessSupervisor::default();
        let (prog, args) = slow();
        let dir = std::env::temp_dir();
        let started = std::time::Instant::now();
        let run = sup.run(&prog, &args, &dir, Duration::from_secs(60), 1024);
        // Dropping the future (a stopped run) ends the command early.
        let r = tokio::time::timeout(Duration::from_millis(500), run).await;
        assert!(r.is_err());
        assert_eq!(sup.active_count(), 0);
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
