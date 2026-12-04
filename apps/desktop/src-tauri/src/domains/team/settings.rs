//! The person's team settings on this device (`<data>/team-settings.json`), per signed-in
//! person and shared project.
//!
//! - **Automatic receive** (docs/plans/website-parity.md, G4, owner decision "ask once, then
//!   remember"): whether a teammate's finished changes are applied to this checkout when they
//!   arrive, without a click. `ask` (the default: nothing was decided), `on` or `off`. It only
//!   lets an apply start by itself: every gate of a person's apply still holds (3-way merge with
//!   conflicts kept aside, the project policy, live claims, unsaved buffers, audit), and files
//!   that can run code are never applied automatically.
//!
//! Keyed by the person's user id, so another person signing in on this device decides for
//! themselves. A corrupt or unreadable file reads as "nothing decided" (`ask`).

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

/// Automatic receive modes.
pub const AUTO_RECEIVE_MODES: [&str; 3] = ["ask", "on", "off"];

/// Writes are one at a time (read, change, write back).
static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("team-settings.json")
}

fn load(data_dir: &Path) -> Map<String, Value> {
    std::fs::read_to_string(file(data_dir)).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

fn mode_of(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("on") => "on",
        Some("off") => "off",
        _ => "ask",
    }
}

/// The person's automatic-receive choice for `project_id` (`ask` when none was made).
pub fn auto_receive(data_dir: &Path, user_id: &str, project_id: &str) -> &'static str {
    if user_id.is_empty() {
        return "ask";
    }
    let all = load(data_dir);
    mode_of(all.get("autoReceive").and_then(|a| a.get(user_id)).and_then(|u| u.get(project_id)))
}

/// Stores the person's choice for `project_id` (`ask` forgets it). Returns the previous mode.
pub fn set_auto_receive(data_dir: &Path, user_id: &str, project_id: &str, mode: &str) -> std::io::Result<&'static str> {
    if user_id.is_empty() || !AUTO_RECEIVE_MODES.contains(&mode) {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid automatic receive setting"));
    }
    let _one_at_a_time = WRITE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut all = load(data_dir);
    let auto = all.entry("autoReceive").or_insert_with(|| Value::Object(Map::new()));
    if !auto.is_object() {
        *auto = Value::Object(Map::new());
    }
    let people = auto.as_object_mut().expect("an object");
    let person = people.entry(user_id).or_insert_with(|| Value::Object(Map::new()));
    if !person.is_object() {
        *person = Value::Object(Map::new());
    }
    let projects = person.as_object_mut().expect("an object");
    let previous = mode_of(projects.get(project_id));
    if mode == "ask" {
        projects.remove(project_id);
    } else {
        projects.insert(project_id.to_string(), Value::String(mode.to_string()));
    }
    std::fs::create_dir_all(data_dir)?;
    let path = file(data_dir);
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&Value::Object(all)).unwrap_or_default())?;
    std::fs::rename(&tmp, &path)?;
    Ok(previous)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::temp_dir;

    const P1: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const P2: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAW";

    #[test]
    fn automatic_receive_is_asked_until_decided_and_remembered_per_person_and_project() {
        let data = temp_dir("conflux-team-settings");
        assert_eq!(auto_receive(&data, "usr_a", P1), "ask", "nothing decided yet");
        assert_eq!(set_auto_receive(&data, "usr_a", P1, "on").unwrap(), "ask");
        assert_eq!(auto_receive(&data, "usr_a", P1), "on");
        assert_eq!(auto_receive(&data, "usr_a", P2), "ask", "per project");
        assert_eq!(auto_receive(&data, "usr_b", P1), "ask", "per person");
        assert_eq!(auto_receive(&data, "", P1), "ask");
        assert_eq!(set_auto_receive(&data, "usr_a", P1, "off").unwrap(), "on");
        assert_eq!(auto_receive(&data, "usr_a", P1), "off");
        // Reversible: back to asking.
        assert_eq!(set_auto_receive(&data, "usr_a", P1, "ask").unwrap(), "off");
        assert_eq!(auto_receive(&data, "usr_a", P1), "ask");
        assert!(set_auto_receive(&data, "usr_a", P1, "always").is_err());
        assert!(set_auto_receive(&data, "", P1, "on").is_err());
        // A corrupt file, or a value it does not know, means nothing was decided.
        set_auto_receive(&data, "usr_a", P2, "on").unwrap();
        std::fs::write(data.join("team-settings.json"), r#"{ "autoReceive": { "usr_a": { "proj_01ARZ3NDEKTSV4RRFFQ69G5FAW": "yes" } } }"#).unwrap();
        assert_eq!(auto_receive(&data, "usr_a", P2), "ask");
        std::fs::write(data.join("team-settings.json"), "not json").unwrap();
        assert_eq!(auto_receive(&data, "usr_a", P2), "ask");
        set_auto_receive(&data, "usr_a", P2, "on").unwrap();
        assert_eq!(auto_receive(&data, "usr_a", P2), "on", "a corrupt file is replaced on the next choice");
    }
}
