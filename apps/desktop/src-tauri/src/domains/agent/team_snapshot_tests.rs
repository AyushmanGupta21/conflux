//! Project files from a teammate (docs/plans/multi-device-agents.md, "Project snapshots"): an
//! agent asked to "import the project from Bob" calls `sync_project_from_teammate`, and the
//! runtime copies Bob's shared files exactly (never model text). A child module of `team_tests`.

use super::*;

const INDEX: &str = "export const total = (a: number, b: number) => a + b;\r\n// line endings stay CRLF\r\n";
const README: &str = "# Shop\n\nRun `npm run dev`.\n";
const PACKAGE: &str = "{ \"name\": \"shop\", \"scripts\": { \"dev\": \"vite\" } }\n";

fn bob_shares(stub: &Stub) -> String {
    stub.add_snapshot(
        "bob",
        &[("src/index.ts", INDEX), ("README.md", README), ("package.json", PACKAGE)],
        vec![json!({ "path": ".env", "reason": "sensitive" }), json!({ "path": "node_modules", "reason": "ignored" })],
    )
}

fn disk(h: &Harness, path: &str) -> Option<Vec<u8>> {
    std::fs::read(h.root.join(path)).ok()
}

#[tokio::test]
async fn the_agent_copies_bob_s_project_exactly_and_package_json_waits_for_a_person() {
    let stub = Stub::start().await;
    let snapshot = bob_shares(&stub);
    let alice = device(&stub, "alice", "Builder", QUIET).await;
    alice.h.mock.enqueue([tool("sync_project_from_teammate", json!({ "member": "Bob" })), done("Imported Bob's project.")]);
    alice.h.start_shared("Import the project from Bob", None);

    // One approval for the file that can run code here, before anything is written.
    let approval = alice.h.wait_for("approval.requested").await;
    assert_eq!(approval["data"]["toolName"], "team_apply_changes");
    let requested = events_of(&alice.h, "tool.requested");
    let apply_request = requested.iter().find(|e| e["data"]["toolName"] == "team_apply_changes").expect("the files to approve are shown");
    assert_eq!(apply_request["data"]["input"]["files"], json!(["package.json"]));
    assert_eq!(apply_request["data"]["input"]["changesetId"], snapshot.as_str());
    assert!(disk(&alice.h, "src/index.ts").is_none(), "nothing is written before the approval");
    alice.h.decide(approval["data"]["approvalId"].as_str().unwrap(), "approved");
    alice.h.wait_for("run.completed").await;

    // Byte-equal, CRLF included; the withheld .env never arrives.
    assert_eq!(disk(&alice.h, "src/index.ts").as_deref(), Some(INDEX.as_bytes()));
    assert_eq!(disk(&alice.h, "README.md").as_deref(), Some(README.as_bytes()));
    assert_eq!(disk(&alice.h, "package.json").as_deref(), Some(PACKAGE.as_bytes()));
    assert!(disk(&alice.h, ".env").is_none());

    // The model got a summary with paths and counts, never the files' contents (it did not type them).
    let result = alice.h.tool_results().join("\n");
    assert!(result.contains("\"applied\":3") && result.contains("\"from\":\"Bob\""), "{result}");
    assert!(result.contains(".env") && result.contains("sensitive"), "{result}");
    let everything_the_model_saw: String = alice.h.mock.requests.lock().iter().flat_map(|r| r.messages.iter().map(|m| m.content.clone())).collect();
    assert!(!everything_the_model_saw.contains("line endings stay CRLF"), "file contents never reach the model");
    // ...and it was told to use the tool, never to retype files.
    assert!(everything_the_model_saw.contains("call sync_project_from_teammate"));

    // The editor plays the files back as this agent's writes.
    let changed: Vec<Value> = events_of(&alice.h, "file.changed");
    let index = changed.iter().find(|e| e["data"]["path"] == "src/index.ts").expect("playback event");
    assert_eq!(index["data"]["action"], "created");
    assert!(index["data"]["ranges"].as_array().is_some_and(|r| !r.is_empty()), "{index}");
    // The timeline says what arrived; the audit has paths and counts, never contents.
    let notes: Vec<Value> = events_of(&alice.h, "team.changes").into_iter().filter(|e| e["data"]["changesetId"] == snapshot.as_str()).collect();
    assert!(notes.last().unwrap()["data"]["message"].as_str().unwrap().starts_with("Copied Bob's project files: 3 files added or updated"), "{notes:?}");
    let audit = audit_rows(&alice.h);
    let imported = audit.iter().find(|a| a.0 == "team.snapshot_imported").expect("audited");
    assert_eq!(imported.1, snapshot);
    assert!(imported.2.contains("\"applied\":3") && !imported.2.contains("export const total"), "{}", imported.2);

    // Asking again changes nothing: every file is already here.
    alice.h.mock.enqueue([tool("sync_project_from_teammate", json!({})), done("Already up to date.")]);
    alice.h.start_shared("Sync the project again", None);
    alice.h.wait_for_nth("run.completed", 2).await;
    let again = alice.h.tool_results().join("\n");
    assert!(again.contains("\"alreadyHere\":3") && again.contains("\"applied\":0"), "{again}");
}

#[tokio::test]
async fn declined_files_that_can_run_code_wait_for_review_and_local_work_is_never_overwritten() {
    let stub = Stub::start().await;
    let snapshot = bob_shares(&stub);
    let alice = device(&stub, "alice", "Builder", QUIET).await;
    std::fs::create_dir_all(alice.h.root.join("src")).unwrap();
    std::fs::write(alice.h.root.join("src/index.ts"), "my own work\n").unwrap();
    alice.h.mock.enqueue([tool("sync_project_from_teammate", json!({})), done("Done.")]);
    alice.h.start_shared("Get Bob's code", None);
    let approval = alice.h.wait_for("approval.requested").await;
    alice.h.decide(approval["data"]["approvalId"].as_str().unwrap(), "rejected");
    alice.h.wait_for("run.completed").await;

    assert_eq!(disk(&alice.h, "src/index.ts").as_deref(), Some(&b"my own work\n"[..]), "a differing file keeps this workspace's version");
    assert!(disk(&alice.h, "package.json").is_none(), "not approved: not written");
    assert_eq!(disk(&alice.h, "README.md").as_deref(), Some(README.as_bytes()));
    let result = alice.h.tool_results().join("\n");
    assert!(result.contains("\"conflicts\":[\"src/index.ts\"]") && result.contains("\"notApprovedCanRunCode\":[\"package.json\"]"), "{result}");
    // Both are kept aside for the person (Compare / Take theirs; the review of package.json).
    let dir = crate::domains::team::apply::incoming_dir(&alice.h.core.paths.data_dir, PROJECT, &snapshot);
    assert_eq!(crate::domains::team::apply::read_incoming(&dir, "src/index.ts").as_deref(), Some(INDEX));
    assert_eq!(crate::domains::team::apply::read_incoming(&dir, "package.json").as_deref(), Some(PACKAGE));
    let record = crate::domains::team::changeset::applied_get(&alice.h.core.db, "ws1", &snapshot).unwrap().expect("recorded");
    assert_eq!(record.status, "incomplete");
    let files = record.files.to_string();
    assert!(files.contains("{\"outcome\":\"skipped\",\"path\":\"package.json\",\"reason\":\"needs_confirmation\"}") || files.contains("\"path\":\"package.json\",\"outcome\":\"skipped\",\"reason\":\"needs_confirmation\""), "{files}");
}

#[tokio::test]
async fn with_nothing_shared_or_an_ambiguous_teammate_the_tool_writes_nothing_and_says_what_to_do() {
    let stub = Stub::start().await;
    let alice = device(&stub, "alice", "Builder", QUIET).await;
    alice.h.mock.enqueue([tool("sync_project_from_teammate", json!({})), done("Nothing to import.")]);
    alice.h.start_shared("Import the project", None);
    alice.h.wait_for("run.completed").await;
    let result = alice.h.tool_results().join("\n");
    assert!(result.contains("No teammate has shared their project files yet"), "{result}");

    // Her own shared files are not "a teammate's".
    stub.add_snapshot("alice", &[("a.ts", "a\n")], vec![]);
    alice.h.mock.enqueue([tool("sync_project_from_teammate", json!({ "member": "Carol" })), done("No Carol.")]);
    alice.h.start_shared("Import Carol's project", None);
    alice.h.wait_for_nth("run.completed", 2).await;
    let result = alice.h.tool_results().join("\n");
    assert!(result.contains("No teammate has shared their project files yet"), "{result}");
    assert!(disk(&alice.h, "a.ts").is_none());
}
