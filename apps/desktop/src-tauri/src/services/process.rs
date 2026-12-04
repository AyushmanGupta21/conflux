//! Child processes (port of `security/envSanitizer.ts`, `security/shellSafety.ts` and the
//! various `execFile` call sites). Commands are always program + argument array — never a
//! shell string — run without a console window, with a sanitised environment, bounded
//! output and a timeout; the child is killed if the caller gives up.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub const DANGEROUS_ENV: [&str; 17] = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "ELECTRON_RUN_AS_NODE",
    "PYTHONPATH",
    "PYTHONHOME",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "RUBYLIB",
    "BASH_ENV",
    "ENV",
    "PROMPT_COMMAND",
    "SSLKEYLOGFILE",
];

pub const MODEL_SECRET_ENV: [&str; 14] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_IDENTITY_TOKEN",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_API_KEY",
    "CONFLUX_MODEL_API_KEY",
    "GROQ_API_KEY",
    "CONFLUX_GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "CONFLUX_OPENROUTER_API_KEY",
    "NVIDIA_API_KEY",
    "CONFLUX_NVIDIA_API_KEY",
];

/// The current environment minus variables that inject code into child processes.
pub fn sanitized_env(overrides: &[(&str, &str)]) -> HashMap<String, String> {
    let blocked = |k: &str| {
        let up = k.to_ascii_uppercase();
        DANGEROUS_ENV.contains(&up.as_str()) || up.contains("NODE_OPTIONS") || up.contains("LD_PRELOAD")
    };
    let mut env: HashMap<String, String> = std::env::vars().filter(|(k, _)| !blocked(k)).collect();
    for (k, v) in overrides {
        if !blocked(k) {
            env.insert((*k).to_string(), (*v).to_string());
        }
    }
    env
}

/// Environment for agent-run commands: also strips model-provider credentials.
pub fn agent_env(overrides: &[(&str, &str)]) -> HashMap<String, String> {
    let mut env = sanitized_env(overrides);
    env.retain(|k, _| !MODEL_SECRET_ENV.contains(&k.to_ascii_uppercase().as_str()));
    env
}

#[derive(Debug, Clone)]
pub struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub truncated: bool,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0) && !self.timed_out
    }
}

pub struct Spec<'a> {
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: Option<&'a Path>,
    pub timeout: Duration,
    pub env: Option<HashMap<String, String>>,
    pub max_output_bytes: usize,
    pub stdin: Option<Vec<u8>>,
}

impl<'a> Spec<'a> {
    pub fn new(program: &'a str, args: &'a [String]) -> Self {
        Self { program, args, cwd: None, timeout: Duration::from_secs(60), env: None, max_output_bytes: 8 * 1024 * 1024, stdin: None }
    }
    pub fn cwd(mut self, cwd: &'a Path) -> Self {
        self.cwd = Some(cwd);
        self
    }
    pub fn timeout(mut self, t: Duration) -> Self {
        self.timeout = t;
        self
    }
    pub fn env(mut self, env: HashMap<String, String>) -> Self {
        self.env = Some(env);
        self
    }
}

/// Windows: no flashing console window for helper processes.
pub fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

pub async fn run(spec: Spec<'_>) -> std::io::Result<Output> {
    let mut cmd = Command::new(spec.program);
    cmd.args(spec.args).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd.stdin(if spec.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    if let Some(cwd) = spec.cwd {
        cmd.current_dir(cwd);
    }
    cmd.env_clear().envs(spec.env.unwrap_or_else(|| sanitized_env(&[])));
    no_window(&mut cmd);
    let mut child = cmd.spawn()?;
    // Whole process tree dies with this future (timeout, cancel, or normal end): no orphaned
    // grandchildren from e.g. `npm.cmd` → node → workers.
    let _tree = ProcessTree::adopt(&child);
    if let Some(input) = spec.stdin {
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            stdin.write_all(&input).await?;
        }
    }
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let limit = spec.max_output_bytes;
    let read = async move {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let (a, b) = tokio::join!(read_bounded(&mut stdout, &mut out, limit), read_bounded(&mut stderr, &mut err, limit));
        (out, err, a.unwrap_or(false) || b.unwrap_or(false))
    };
    let work = async {
        let (out, err, truncated) = read.await;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status.code(), out, err, truncated))
    };
    match tokio::time::timeout(spec.timeout, work).await {
        Ok(result) => {
            let (code, out, err, truncated) = result?;
            Ok(Output {
                code,
                stdout: String::from_utf8_lossy(&out).into_owned(),
                stderr: String::from_utf8_lossy(&err).into_owned(),
                timed_out: false,
                truncated,
            })
        }
        // Dropping the future drops the child (kill_on_drop).
        Err(_) => Ok(Output { code: None, stdout: String::new(), stderr: String::new(), timed_out: true, truncated: false }),
    }
}

/// Ties a child and every process it starts to a Windows Job Object configured with
/// `KILL_ON_JOB_CLOSE`: dropping this value terminates the whole tree. On other platforms it
/// is a no-op (callers still rely on `kill_on_drop` for the direct child).
pub struct ProcessTree {
    #[cfg(windows)]
    job: windows::Win32::Foundation::HANDLE,
}

// The job handle is an owned kernel handle; it is safe to move between threads.
unsafe impl Send for ProcessTree {}
unsafe impl Sync for ProcessTree {}

impl ProcessTree {
    /// Returns `None` if the job could not be created or assigned (the child still runs).
    pub fn adopt(child: &tokio::process::Child) -> Option<Self> {
        #[cfg(windows)]
        {
            Self::adopt_handle(child.raw_handle()?)
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            None
        }
    }

    /// Adopts a process by its raw Windows handle (e.g. from `std::process::Child`).
    #[cfg(windows)]
    pub fn adopt_handle(handle: std::os::windows::io::RawHandle) -> Option<Self> {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if configured.is_err() || AssignProcessToJobObject(job, HANDLE(handle)).is_err() {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Self { job })
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.job);
        }
    }
}

async fn read_bounded<R: tokio::io::AsyncRead + Unpin>(r: &mut R, buf: &mut Vec<u8>, limit: usize) -> std::io::Result<bool> {
    let mut chunk = [0u8; 16 * 1024];
    let mut truncated = false;
    loop {
        let n = r.read(&mut chunk).await?;
        if n == 0 {
            return Ok(truncated);
        }
        let room = limit.saturating_sub(buf.len());
        if room > 0 {
            buf.extend_from_slice(&chunk[..n.min(room)]);
        }
        if n > room {
            truncated = true; // keep draining so the child never blocks on a full pipe
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_strips_injection_and_model_secrets() {
        let env = agent_env(&[("NODE_OPTIONS", "--require evil"), ("ANTHROPIC_API_KEY", "sk"), ("FOO", "bar")]);
        assert_eq!(env.get("FOO").map(String::as_str), Some("bar"));
        assert!(!env.contains_key("NODE_OPTIONS"));
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn timeout_kills_the_whole_process_tree() {
        let pid_file = std::env::temp_dir().join(format!("conflux-tree-{}.txt", uuid::Uuid::new_v4()));
        // The child starts a long-lived grandchild, records its pid, then hangs.
        let script = format!(
            "$p = Start-Process -PassThru -WindowStyle Hidden powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60'; Set-Content -Path '{}' -Value $p.Id; Start-Sleep 60",
            pid_file.display()
        );
        let args = vec!["-NoProfile".to_string(), "-Command".to_string(), script];
        let out = run(Spec::new("powershell", &args).timeout(Duration::from_secs(8))).await.unwrap();
        assert!(out.timed_out);
        let pid: u32 = std::fs::read_to_string(&pid_file).expect("grandchild started").trim().parse().unwrap();
        let _ = std::fs::remove_file(&pid_file);
        tokio::time::sleep(Duration::from_millis(500)).await;
        let listing = std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
        let text = String::from_utf8_lossy(&listing.stdout);
        assert!(!text.contains(&pid.to_string()), "grandchild {pid} survived: {text}");
    }

    #[tokio::test]
    async fn runs_with_args_and_times_out() {
        let args = vec!["--version".to_string()];
        let out = run(Spec::new("git", &args)).await.unwrap();
        assert!(out.success());
        assert!(out.stdout.starts_with("git version"));

        #[cfg(windows)]
        let (prog, args) = ("powershell", vec!["-NoProfile".to_string(), "-Command".to_string(), "Start-Sleep 5".to_string()]);
        #[cfg(not(windows))]
        let (prog, args) = ("sleep", vec!["5".to_string()]);
        let slow = run(Spec::new(prog, &args).timeout(Duration::from_millis(300))).await.unwrap();
        assert!(slow.timed_out);
    }
}
