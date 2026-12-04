//! Shell-injection checks (port of `security/shellSafety.ts`, TASK-SEC-004).
//!
//! CONFLUX itself never builds shell strings (`services::process` takes a program plus an
//! argument array). These checks are for commands that originate outside Rust — agent tool
//! calls and model output — before they are turned into a program + arguments.

use once_cell::sync::Lazy;
use regex::Regex;

const METACHARACTERS: [char; 11] = [';', '&', '|', '`', '$', '<', '>', '^', '!', '\n', '\r'];

#[derive(Debug, Clone, PartialEq)]
pub struct CommandSafety {
    pub safe: bool,
    pub reason: Option<String>,
    pub detected: Vec<char>,
}

impl CommandSafety {
    fn unsafe_because(reason: String, detected: Vec<char>) -> Self {
        Self { safe: false, reason: Some(reason), detected }
    }
}

pub fn detect_shell_metacharacters(input: &str) -> Vec<char> {
    METACHARACTERS.iter().copied().filter(|c| input.contains(*c)).collect()
}

/// The executable must not contain metacharacters (unless chaining is explicitly allowed);
/// no argument may contain NUL or subshell syntax (`$(`, backticks, `${`).
pub fn validate_command_safety(command: &str, args: &[&str], allow_chaining: bool) -> CommandSafety {
    if command.contains('\0') {
        return CommandSafety::unsafe_because("Command contains null bytes.".into(), vec![]);
    }
    let meta = detect_shell_metacharacters(command);
    if !meta.is_empty() && !allow_chaining {
        let list = meta.iter().map(|c| c.escape_default().to_string()).collect::<Vec<_>>().join(", ");
        return CommandSafety::unsafe_because(format!("Command executable contains prohibited shell metacharacters: {list}"), meta);
    }
    for (i, arg) in args.iter().enumerate() {
        if arg.contains('\0') {
            return CommandSafety::unsafe_because(format!("Argument at index {i} contains null bytes."), vec![]);
        }
        if arg.contains("$(") || arg.contains('`') || arg.contains("${") {
            return CommandSafety::unsafe_because(format!("Argument at index {i} contains subshell evaluation syntax."), vec![]);
        }
    }
    CommandSafety { safe: true, reason: None, detected: vec![] }
}

/// Disarms chaining operators and command substitution in free text.
pub fn sanitize_shell_command(input: &str) -> String {
    static SUBSHELL: Lazy<Regex> = Lazy::new(|| Regex::new(r"\$\([^)]*\)").expect("valid regex"));
    static BACKTICK: Lazy<Regex> = Lazy::new(|| Regex::new(r"`[^`]*`").expect("valid regex"));
    let cleaned: String = input.chars().filter(|c| !matches!(c, '\0' | '\r' | '\n')).map(|c| if matches!(c, ';' | '&' | '|') { '_' } else { c }).collect();
    let cleaned = SUBSHELL.replace_all(&cleaned, "");
    BACKTICK.replace_all(&cleaned, "").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_chaining_and_subshells() {
        assert!(validate_command_safety("git", &["status", "--short"], false).safe);
        assert!(!validate_command_safety("git;rm", &[], false).safe);
        assert!(validate_command_safety("a && b", &[], true).safe);
        assert!(!validate_command_safety("git", &["$(whoami)"], false).safe);
        assert!(!validate_command_safety("git", &["`id`"], false).safe);
        assert!(!validate_command_safety("git", &["${HOME}"], false).safe);
        assert!(!validate_command_safety("git", &["a\0b"], false).safe);
        assert_eq!(detect_shell_metacharacters("a | b > c"), ['|', '>']);
    }

    #[test]
    fn sanitizer_disarms_operators() {
        assert_eq!(sanitize_shell_command("file.txt; rm -rf /"), "file.txt_ rm -rf /");
        assert_eq!(sanitize_shell_command("echo $(whoami) `id` done"), "echo   done");
        assert_eq!(sanitize_shell_command("a && b\nc"), "a __ bc");
    }
}
