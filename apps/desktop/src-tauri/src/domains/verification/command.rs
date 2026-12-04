//! Verification commands. The Electron app ran them through a shell; here a command line is
//! split into program + arguments (double/single quotes, `\"` inside double quotes) and run
//! with `services::process::run` — no shell, so shell operators (`&&`, `|`, `;`, `<`, `>`,
//! backticks, `$(`) are rejected instead of interpreted. The program is resolved on `PATH`
//! (with `PATHEXT`, so `npm` finds `npm.cmd`) or, for a relative path, inside the workspace.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::fs::pathsafe;
use crate::services::process::{self, Spec};
use crate::services::redact;

/// Fallback when the project defines no script for a task (as in the Electron app).
pub const NOOP_COMMAND: &str = "node -e \"process.exit(0)\"";
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

pub fn split_command_line(line: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut has_token = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                has_token = true;
                loop {
                    match chars.next() {
                        Some('\\') if matches!(chars.peek(), Some('"') | Some('\\')) => current.push(chars.next().unwrap_or('\\')),
                        Some('"') => break,
                        Some(ch) => current.push(ch),
                        None => return Err("The command has an unterminated double quote.".into()),
                    }
                }
            }
            '\'' => {
                has_token = true;
                loop {
                    match chars.next() {
                        Some('\'') => break,
                        Some(ch) => current.push(ch),
                        None => return Err("The command has an unterminated single quote.".into()),
                    }
                }
            }
            c if c.is_whitespace() => {
                if c == '\n' || c == '\r' {
                    return Err("The command must be a single line.".into());
                }
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            '&' | '|' | ';' | '<' | '>' | '`' => {
                return Err(format!(
                    "Shell operator \"{c}\" is not supported: verification commands run without a shell. Put pipelines in a package.json script."
                ));
            }
            '$' if chars.peek() == Some(&'(') => {
                return Err("Command substitution \"$(\" is not supported: verification commands run without a shell.".into());
            }
            c => {
                has_token = true;
                current.push(c);
            }
        }
    }
    if has_token {
        args.push(current);
    }
    if args.is_empty() {
        return Err("The command is empty.".into());
    }
    Ok(args)
}

/// Resolves the program: a path containing a separator must stay inside the workspace;
/// a bare name is looked up on `PATH`.
pub fn resolve_program(program: &str, root: &Path) -> Result<PathBuf, String> {
    if program.contains('/') || program.contains('\\') {
        let path = pathsafe::resolve_within(root, program).map_err(|e| format!("Program \"{program}\" is not allowed: {e}"))?;
        return if path.is_file() { Ok(path) } else { Err(format!("Program \"{program}\" was not found in the workspace.")) };
    }
    which::which(program).map_err(|_| format!("Command \"{program}\" was not found on PATH."))
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunOutcome {
    pub exit_code: Option<i64>,
    /// stdout then stderr, secret-redacted.
    pub output: String,
    pub duration_ms: i64,
    /// The command ran out of time: not a failure of the code it checks, so it is reported as
    /// `timed_out`, never as `failed`.
    pub timed_out: bool,
}

impl RunOutcome {
    pub fn passed(&self) -> bool {
        self.exit_code == Some(0)
    }
}

/// Runs a verification command in `root` with the agent environment (no model credentials).
/// Never fails: spawn errors, timeouts and rejected command lines become a failed outcome.
pub async fn run(command: &str, root: &Path, timeout: Duration) -> RunOutcome {
    let started = Instant::now();
    let finish = |exit_code, output: String| RunOutcome { exit_code, output: redact::redact(&output), duration_ms: started.elapsed().as_millis() as i64, timed_out: false };
    let argv = match split_command_line(command) {
        Ok(a) => a,
        Err(e) => return finish(None, e),
    };
    let program = match resolve_program(&argv[0], root) {
        Ok(p) => p,
        Err(e) => return finish(None, e),
    };
    let program = program.to_string_lossy().into_owned();
    let args = argv[1..].to_vec();
    let mut spec = Spec::new(&program, &args).cwd(root).timeout(timeout).env(process::agent_env(&[]));
    spec.max_output_bytes = MAX_OUTPUT_BYTES;
    match process::run(spec).await {
        Ok(out) if out.timed_out => RunOutcome {
            timed_out: true,
            ..finish(None, format!("The check did not finish within {} seconds, so it was stopped. This says nothing about the code: run it again, or run it yourself on a less busy machine.", timeout.as_secs()))
        },
        Ok(out) => {
            let mut text = out.stdout;
            if !out.stderr.is_empty() {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&out.stderr);
            }
            if out.truncated {
                text.push_str("\n[output truncated]");
            }
            finish(out.code.map(i64::from), text)
        }
        Err(e) => finish(None, format!("Verification command could not be started: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_like_a_shell_without_one() {
        assert_eq!(split_command_line("npm run lint").unwrap(), vec!["npm", "run", "lint"]);
        assert_eq!(
            split_command_line(r#"node -e "console.log(\"passed test\"); process.exit(0)""#).unwrap(),
            vec!["node", "-e", "console.log(\"passed test\"); process.exit(0)"]
        );
        assert_eq!(split_command_line("a 'b c' \"\" d").unwrap(), vec!["a", "b c", "", "d"]);
        assert_eq!(split_command_line(r#"tool C:\dir\file "x\y""#).unwrap(), vec!["tool", r"C:\dir\file", r"x\y"]);
        for bad in ["npm test && rm -rf /", "a | b", "a; b", "a > out", "echo $(whoami)", "a `b`", "\"open", "", "a\nb"] {
            assert!(split_command_line(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn programs_resolve_inside_the_workspace_or_on_path() {
        let root = crate::domains::checks::testing::temp_dir("conflux-cmd");
        assert!(resolve_program("git", &root).is_ok());
        assert!(resolve_program("../outside.exe", &root).is_err());
        assert!(resolve_program("./missing.exe", &root).is_err());
        assert!(resolve_program("definitely-not-a-program-xyz", &root).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn runs_and_reports_exit_codes() {
        let root = crate::domains::checks::testing::temp_dir("conflux-cmd-run");
        let ok = run("git --version", &root, Duration::from_secs(30)).await;
        assert!(ok.passed(), "{ok:?}");
        assert!(ok.output.contains("git version"));
        let bad = run("git definitely-not-a-subcommand", &root, Duration::from_secs(30)).await;
        assert!(!bad.passed());
        assert!(bad.exit_code.is_some());
        let rejected = run("git status && git log", &root, Duration::from_secs(30)).await;
        assert_eq!(rejected.exit_code, None);
        assert!(rejected.output.contains("not supported"));
        assert!(!ok.timed_out && !bad.timed_out && !rejected.timed_out);
        let _ = std::fs::remove_dir_all(root);
    }

    /// Running out of time is reported as such: not passed, not a code failure.
    #[tokio::test]
    async fn a_check_that_runs_out_of_time_is_timed_out_not_failed() {
        let root = crate::domains::checks::testing::temp_dir("conflux-cmd-timeout");
        let slow = if cfg!(windows) { "ping -n 6 127.0.0.1" } else { "sleep 5" };
        let out = run(slow, &root, Duration::from_millis(800)).await;
        assert!(out.timed_out, "{out:?}");
        assert!(!out.passed());
        assert!(out.output.contains("did not finish within"), "{}", out.output);
        let _ = std::fs::remove_dir_all(root);
    }
}
