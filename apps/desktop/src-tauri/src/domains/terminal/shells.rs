//! Shell detection (port of `terminal/shellDetection.ts`).
//!
//! Probes well-known install locations instead of spawning anything: a shell whose executable
//! is absent is simply not offered. `%ProgramFiles%` and `%ProgramW6432%` name the same folder
//! on 64-bit Windows, so one Git Bash install can be found twice — the first hit per id wins.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Shell ids accepted by `shellInfoSchema`.
pub const SHELL_IDS: [&str; 5] = ["pwsh", "powershell", "gitbash", "wsl", "cmd"];

/// docs/desktop.md #31: detected preferred shell → safe Windows default.
const PREFERRED_ORDER: [&str; 5] = ["pwsh", "powershell", "gitbash", "cmd", "wsl"];

#[derive(Debug, Clone, PartialEq)]
pub struct ShellInfo {
    pub id: &'static str,
    pub display_name: &'static str,
    pub executable_path: PathBuf,
    pub args: Vec<String>,
}

fn shell(id: &'static str, display_name: &'static str, executable_path: PathBuf, args: &[&str]) -> ShellInfo {
    ShellInfo { id, display_name, executable_path, args: args.iter().map(|a| (*a).to_string()).collect() }
}

/// Every place a shell may be installed, in the TS candidate order.
fn candidates(env: &dyn Fn(&str) -> Option<String>) -> Vec<ShellInfo> {
    let var = |k: &str| env(k).filter(|v| !v.is_empty());
    let system_root = PathBuf::from(var("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()));
    let program_files = PathBuf::from(var("ProgramFiles").unwrap_or_else(|| "C:\\Program Files".into()));
    let system32 = system_root.join("System32");

    let mut out = vec![
        shell("pwsh", "PowerShell 7", program_files.join("PowerShell").join("7").join("pwsh.exe"), &["-NoLogo"]),
        shell(
            "powershell",
            "Windows PowerShell",
            system32.join("WindowsPowerShell").join("v1.0").join("powershell.exe"),
            &["-NoLogo"],
        ),
    ];
    for root in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"].into_iter().filter_map(var) {
        out.push(shell("gitbash", "Git Bash", Path::new(&root).join("Git").join("bin").join("bash.exe"), &["--login", "-i"]));
    }
    out.push(shell("wsl", "WSL", system32.join("wsl.exe"), &[]));
    out.push(shell("cmd", "Command Prompt", system32.join("cmd.exe"), &[]));
    out
}

/// Shells whose executable exists, one per id (never fails; may be empty).
pub fn detect_with(env: &dyn Fn(&str) -> Option<String>) -> Vec<ShellInfo> {
    let mut seen = HashSet::new();
    candidates(env).into_iter().filter(|s| s.executable_path.is_file() && seen.insert(s.id)).collect()
}

pub fn detect() -> Vec<ShellInfo> {
    detect_with(&|k| std::env::var(k).ok())
}

/// The preferred available shell, falling back to `cmd.exe` (present on every Windows install).
pub fn default_shell_with(available: &[ShellInfo], env: &dyn Fn(&str) -> Option<String>) -> ShellInfo {
    for id in PREFERRED_ORDER {
        if let Some(found) = available.iter().find(|s| s.id == id) {
            return found.clone();
        }
    }
    let system_root = env("SystemRoot").filter(|v| !v.is_empty()).unwrap_or_else(|| "C:\\Windows".into());
    shell("cmd", "Command Prompt", Path::new(&system_root).join("System32").join("cmd.exe"), &[])
}

pub fn default_shell(available: &[ShellInfo]) -> ShellInfo {
    default_shell_with(available, &|k| std::env::var(k).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct FakeWindows {
        root: PathBuf,
        vars: HashMap<String, String>,
    }

    impl FakeWindows {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("conflux-shells-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join("System32").join("WindowsPowerShell").join("v1.0")).unwrap();
            let mut vars = HashMap::new();
            vars.insert("SystemRoot".to_string(), root.to_string_lossy().into_owned());
            vars.insert("ProgramFiles".to_string(), root.join("Program Files").to_string_lossy().into_owned());
            Self { root, vars }
        }
        fn touch(&self, rel: &[&str]) {
            let path = rel.iter().fold(self.root.clone(), |p, s| p.join(s));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"").unwrap();
        }
        fn env(&self) -> impl Fn(&str) -> Option<String> + '_ {
            move |k| self.vars.get(k).cloned()
        }
        fn ids(&self) -> Vec<&'static str> {
            detect_with(&self.env()).into_iter().map(|s| s.id).collect()
        }
    }

    impl Drop for FakeWindows {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn only_returns_shells_that_exist() {
        let w = FakeWindows::new();
        assert!(w.ids().is_empty(), "nothing installed → empty list, never an error");
        w.touch(&["System32", "cmd.exe"]);
        assert_eq!(w.ids(), vec!["cmd"]);
        w.touch(&["System32", "WindowsPowerShell", "v1.0", "powershell.exe"]);
        let mut ids = w.ids();
        ids.sort_unstable();
        assert_eq!(ids, vec!["cmd", "powershell"]);
    }

    #[test]
    fn git_bash_is_listed_once_when_program_files_aliases_match() {
        let mut w = FakeWindows::new();
        w.touch(&["Program Files", "Git", "bin", "bash.exe"]);
        let pf = w.vars["ProgramFiles"].clone();
        w.vars.insert("ProgramW6432".into(), pf);
        let shells = detect_with(&w.env());
        let git: Vec<_> = shells.iter().filter(|s| s.id == "gitbash").collect();
        assert_eq!(git.len(), 1);
        assert_eq!(git[0].args, vec!["--login", "-i"]);
    }

    #[test]
    fn default_prefers_pwsh_and_falls_back_to_cmd() {
        let w = FakeWindows::new();
        let fallback = default_shell_with(&detect_with(&w.env()), &w.env());
        assert_eq!(fallback.id, "cmd");
        assert!(fallback.executable_path.ends_with("cmd.exe"));

        w.touch(&["Program Files", "PowerShell", "7", "pwsh.exe"]);
        w.touch(&["System32", "WindowsPowerShell", "v1.0", "powershell.exe"]);
        w.touch(&["System32", "cmd.exe"]);
        assert_eq!(default_shell_with(&detect_with(&w.env()), &w.env()).id, "pwsh");
    }

    #[test]
    fn every_candidate_id_is_in_the_contract_enum() {
        let w = FakeWindows::new();
        assert!(candidates(&w.env()).iter().all(|s| SHELL_IDS.contains(&s.id)));
    }
}
