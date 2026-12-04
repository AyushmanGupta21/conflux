//! Live PTY sessions (port of `terminal/terminalService.ts`, node-pty → portable-pty/ConPTY).
//!
//! The renderer never touches a PTY directly. Each session runs three threads:
//!   * reader — blocking reads from the PTY output, handed over a bounded channel (so a slow
//!     consumer back-pressures the shell instead of growing memory),
//!   * pump   — batches output for ~16 ms (or 64 KiB) and emits it as UTF-8 text, never
//!     splitting a multi-byte character across two events,
//!   * waiter — waits for the shell to exit, closes the pseudo console (which ends the reader),
//!     lets the pump flush, then emits the exit event.
//!
//! Disposing a session kills the shell and closes the pseudo console; Windows then sends
//! `CTRL_CLOSE_EVENT` to anything else attached to that console.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;

use crate::error::{IpcError, IpcResult};

/// Ceiling against runaway terminal spawning (docs/security.md: restrict process count).
pub const MAX_SESSIONS_PER_WORKSPACE: usize = 8;
const FLUSH_INTERVAL: Duration = Duration::from_millis(16);
const MAX_BATCH_BYTES: usize = 64 * 1024;
/// How long the exit event waits for buffered output after the shell has exited.
const EXIT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Mirrors `terminalSessionSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: String,
    pub workspace_id: String,
    pub shell_id: String,
    pub cwd: String,
    pub cols: u32,
    pub rows: u32,
    pub pid: u32,
    pub state: &'static str,
}

/// `terminal:data` payload.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataPayload {
    pub session_id: String,
    pub data: String,
}

/// `terminal:exit` payload.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExitPayload {
    pub session_id: String,
    pub exit_code: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TerminalEvent {
    Data(DataPayload),
    Exit(ExitPayload),
}

pub type Sink = Arc<dyn Fn(TerminalEvent) + Send + Sync>;

pub struct SpawnSpec {
    pub workspace_id: String,
    pub shell_id: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub cols: u32,
    pub rows: u32,
    pub env: HashMap<String, String>,
}

type Writer = Arc<Mutex<Box<dyn Write + Send>>>;

struct Session {
    info: TerminalSessionInfo,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Writer,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Session {
    /// Kills the shell and closes the pseudo console. Call without holding the sessions lock.
    fn terminate(mut self) {
        if self.info.state == "running" {
            let _ = self.killer.kill();
        }
        // `ClosePseudoConsole` can block on Windows 10 until conhost has drained its output;
        // the shell is already dead, so never make the caller (IPC, exit) wait for that.
        if let Some(master) = self.master.take() {
            spawn_named("conflux-pty-close", move || drop(master));
        }
    }
}

type Sessions = Arc<Mutex<HashMap<String, Session>>>;

pub struct TerminalManager {
    sessions: Sessions,
    /// Serialises the limit check with the insert so concurrent creates cannot exceed it.
    spawn_lock: Mutex<()>,
    sink: Sink,
}

fn not_running() -> IpcError {
    IpcError::not_found("That terminal session is not running.")
}

fn pty_size(cols: u32, rows: u32) -> PtySize {
    PtySize { rows: rows.min(u16::MAX as u32) as u16, cols: cols.min(u16::MAX as u32) as u16, pixel_width: 0, pixel_height: 0 }
}

impl TerminalManager {
    pub fn new(sink: Sink) -> Self {
        Self { sessions: Arc::default(), spawn_lock: Mutex::new(()), sink }
    }

    /// Spawns `spec.program` (argument array, never a shell string) on a new pseudo console.
    pub fn create(&self, spec: SpawnSpec) -> IpcResult<TerminalSessionInfo> {
        let _guard = self.spawn_lock.lock();
        let running = self
            .sessions
            .lock()
            .values()
            .filter(|s| s.info.workspace_id == spec.workspace_id && s.info.state == "running")
            .count();
        if running >= MAX_SESSIONS_PER_WORKSPACE {
            return Err(IpcError::invalid(format!(
                "Too many open terminals for this workspace (limit {MAX_SESSIONS_PER_WORKSPACE})."
            )));
        }

        let spawn_failed = |e: &dyn std::fmt::Display| {
            log::warn!("terminal spawn failed: {e}");
            IpcError::internal("The terminal could not be started.")
        };
        let pair = native_pty_system().openpty(pty_size(spec.cols, spec.rows)).map_err(|e| spawn_failed(&e))?;
        let mut cmd = CommandBuilder::new(&spec.program);
        cmd.args(&spec.args);
        cmd.cwd(&spec.cwd);
        cmd.env_clear();
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| spawn_failed(&e))?;
        drop(pair.slave);
        let killer = child.clone_killer();
        let io = pair.master.try_clone_reader().and_then(|r| Ok((r, pair.master.take_writer()?)));
        let (reader, writer) = match io {
            Ok(rw) => rw,
            Err(e) => {
                let _ = child.kill();
                return Err(spawn_failed(&e));
            }
        };

        let id = uuid::Uuid::new_v4().to_string();
        let info = TerminalSessionInfo {
            id: id.clone(),
            workspace_id: spec.workspace_id,
            shell_id: spec.shell_id,
            cwd: spec.cwd.to_string_lossy().into_owned(),
            cols: spec.cols,
            rows: spec.rows,
            pid: child.process_id().unwrap_or(0),
            state: "running",
        };
        let writer: Writer = Arc::new(Mutex::new(writer));
        self.sessions.lock().insert(
            id.clone(),
            Session { info: info.clone(), master: Some(pair.master), writer: writer.clone(), killer },
        );

        // reader → pump
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
        spawn_named("conflux-pty-read", move || read_loop(reader, tx, writer));
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let (pump_id, pump_sink) = (id.clone(), self.sink.clone());
        spawn_named("conflux-pty-pump", move || {
            pump(rx, &pump_id, &pump_sink);
            let _ = done_tx.send(());
        });

        // waiter: exit → close console → drain → exit event
        let (sessions, sink) = (self.sessions.clone(), self.sink.clone());
        spawn_named("conflux-pty-wait", move || {
            let exit_code = child.wait().map(|s| i64::from(s.exit_code())).unwrap_or(-1);
            let master = sessions.lock().get_mut(&id).and_then(|s| {
                s.info.state = "exited";
                s.master.take()
            });
            drop(master);
            let _ = done_rx.recv_timeout(EXIT_DRAIN_TIMEOUT);
            sink(TerminalEvent::Exit(ExitPayload { session_id: id, exit_code }));
        });
        Ok(info)
    }

    /// The session if it is running and belongs to `workspace_id` (the open workspace).
    fn running_writer(&self, session_id: &str, workspace_id: Option<&str>) -> IpcResult<Writer> {
        let sessions = self.sessions.lock();
        match sessions.get(session_id) {
            Some(s) if s.info.state == "running" && Some(s.info.workspace_id.as_str()) == workspace_id => Ok(s.writer.clone()),
            _ => Err(not_running()),
        }
    }

    /// Passes input to the shell as-is (it is an interactive shell the user controls).
    pub fn write(&self, session_id: &str, workspace_id: Option<&str>, data: &[u8]) -> IpcResult<()> {
        let writer = self.running_writer(session_id, workspace_id)?;
        let mut w = writer.lock();
        w.write_all(data).and_then(|_| w.flush()).map_err(|e| {
            log::debug!("terminal write failed: {e}");
            IpcError::internal("Writing to the terminal failed.")
        })
    }

    pub fn resize(&self, session_id: &str, workspace_id: Option<&str>, cols: u32, rows: u32) -> IpcResult<()> {
        let mut sessions = self.sessions.lock();
        let session = match sessions.get_mut(session_id) {
            Some(s) if s.info.state == "running" && Some(s.info.workspace_id.as_str()) == workspace_id => s,
            _ => return Err(not_running()),
        };
        let master = session.master.as_ref().ok_or_else(not_running)?;
        master.resize(pty_size(cols, rows)).map_err(|e| {
            log::debug!("terminal resize failed: {e}");
            IpcError::internal("Resizing the terminal failed.")
        })?;
        session.info.cols = cols;
        session.info.rows = rows;
        Ok(())
    }

    /// Kills and forgets a session of `workspace_id`; unknown ids are a no-op (like the TS).
    pub fn dispose(&self, session_id: &str, workspace_id: Option<&str>) {
        let removed = {
            let mut sessions = self.sessions.lock();
            match sessions.get(session_id) {
                Some(s) if Some(s.info.workspace_id.as_str()) == workspace_id => sessions.remove(session_id),
                _ => None,
            }
        };
        if let Some(session) = removed {
            session.terminate();
        }
    }

    /// Kills every session whose workspace does not satisfy `keep`.
    pub fn dispose_where(&self, keep: impl Fn(&TerminalSessionInfo) -> bool) {
        let removed: Vec<Session> = {
            let mut sessions = self.sessions.lock();
            let ids: Vec<String> = sessions.iter().filter(|(_, s)| !keep(&s.info)).map(|(id, _)| id.clone()).collect();
            ids.iter().filter_map(|id| sessions.remove(id)).collect()
        };
        for session in removed {
            session.terminate();
        }
    }

    pub fn dispose_all(&self) {
        self.dispose_where(|_| false);
    }

    pub fn session(&self, session_id: &str) -> Option<TerminalSessionInfo> {
        self.sessions.lock().get(session_id).map(|s| s.info.clone())
    }
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        self.dispose_all();
    }
}

fn spawn_named(name: &str, f: impl FnOnce() + Send + 'static) {
    if let Err(e) = std::thread::Builder::new().name(name.to_string()).spawn(f) {
        log::error!("could not start {name} thread: {e}");
    }
}

/// `portable-pty` opens the console with `PSEUDOCONSOLE_INHERIT_CURSOR`, so conhost starts by
/// asking for the cursor position (`ESC[6n`) and renders nothing until it is answered. The
/// core answers that one start-up query itself ("top-left" — the terminal is new) instead of
/// relying on the renderer having subscribed before the first event; later queries from
/// programs in the shell go to the renderer's terminal as usual.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_REPLY: &[u8] = b"\x1b[1;1R";
const HANDSHAKE_WINDOW: usize = 4096;

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Strips the start-up cursor query from `chunk`; returns whether it was found.
fn take_startup_query(chunk: &mut Vec<u8>) -> bool {
    match find(chunk, CURSOR_QUERY) {
        Some(pos) => {
            chunk.drain(pos..pos + CURSOR_QUERY.len());
            true
        }
        None => false,
    }
}

fn read_loop(mut reader: Box<dyn Read + Send>, tx: mpsc::SyncSender<Vec<u8>>, writer: Writer) {
    let mut buf = [0u8; 8192];
    let mut handshake_bytes_left = HANDSHAKE_WINDOW;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut chunk = buf[..n].to_vec();
        if handshake_bytes_left > 0 {
            if take_startup_query(&mut chunk) {
                handshake_bytes_left = 0;
                let mut w = writer.lock();
                let _ = w.write_all(CURSOR_REPLY).and_then(|_| w.flush());
            } else {
                handshake_bytes_left = handshake_bytes_left.saturating_sub(n);
            }
        }
        if !chunk.is_empty() && tx.send(chunk).is_err() {
            break;
        }
    }
}

/// Batches chunks into events until the reader closes.
fn pump(rx: Receiver<Vec<u8>>, session_id: &str, sink: &Sink) {
    let mut pending: Vec<u8> = Vec::new();
    let emit = |text: String| {
        if !text.is_empty() {
            sink(TerminalEvent::Data(DataPayload { session_id: session_id.to_string(), data: text }));
        }
    };
    loop {
        match rx.recv() {
            Ok(chunk) => pending.extend_from_slice(&chunk),
            Err(_) => break,
        }
        let deadline = Instant::now() + FLUSH_INTERVAL;
        let mut closed = false;
        while pending.len() < MAX_BATCH_BYTES {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            match rx.recv_timeout(deadline - now) {
                Ok(chunk) => pending.extend_from_slice(&chunk),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
        emit(take_utf8(&mut pending));
        if closed {
            break;
        }
    }
    emit(String::from_utf8_lossy(&pending).into_owned());
}

/// Length of an incomplete UTF-8 sequence at the end of `b` (0 if it ends on a boundary).
fn incomplete_tail_len(b: &[u8]) -> usize {
    let n = b.len();
    for back in 1..=n.min(3) {
        let byte = b[n - back];
        if byte & 0b1100_0000 == 0b1000_0000 {
            continue; // continuation byte: keep looking for the lead byte
        }
        let need = match byte {
            0xF0..=0xFF => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if need > back { back } else { 0 };
    }
    0
}

/// Decodes everything but a trailing partial character, which stays in `buf` for next time.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let keep = incomplete_tail_len(buf);
    let tail = buf.split_off(buf.len() - keep);
    let text = String::from_utf8_lossy(buf).into_owned();
    *buf = tail;
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Sender;

    #[test]
    fn utf8_is_never_split_across_events() {
        let euro = "€".as_bytes(); // 3 bytes
        let mut buf = b"ab".to_vec();
        buf.extend_from_slice(&euro[..2]);
        assert_eq!(take_utf8(&mut buf), "ab");
        assert_eq!(buf, euro[..2].to_vec());
        buf.extend_from_slice(&euro[2..]);
        assert_eq!(take_utf8(&mut buf), "€");
        assert!(buf.is_empty());
        // Invalid bytes in the middle are replaced, not kept forever.
        let mut bad = vec![b'a', 0xFF, b'b'];
        assert_eq!(take_utf8(&mut bad), "a\u{FFFD}b");
    }

    #[test]
    fn startup_cursor_query_is_stripped() {
        let mut chunk = b"\x1b[?9001h\x1b[6nhello".to_vec();
        assert!(take_startup_query(&mut chunk));
        assert_eq!(chunk, b"\x1b[?9001hhello".to_vec());
        let mut plain = b"hello".to_vec();
        assert!(!take_startup_query(&mut plain));
        assert_eq!(plain, b"hello".to_vec());
    }

    fn collecting_manager() -> (TerminalManager, Receiver<TerminalEvent>) {
        let (tx, rx) = mpsc::channel::<TerminalEvent>();
        let tx: Mutex<Sender<TerminalEvent>> = Mutex::new(tx);
        let sink: Sink = Arc::new(move |e| {
            let _ = tx.lock().send(e);
        });
        (TerminalManager::new(sink), rx)
    }

    #[cfg(windows)]
    fn cmd_spec(workspace: &str, args: &[&str]) -> SpawnSpec {
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        SpawnSpec {
            workspace_id: workspace.into(),
            shell_id: "cmd".into(),
            program: PathBuf::from(system_root).join("System32").join("cmd.exe"),
            args: args.iter().map(|a| (*a).to_string()).collect(),
            cwd: std::env::temp_dir(),
            cols: 80,
            rows: 24,
            env: crate::services::process::sanitized_env(&[("CONFLUX_PTY_TEST", "1")]),
        }
    }

    /// Collects events for `session_id` until its exit event (or the timeout).
    fn until_exit(rx: &Receiver<TerminalEvent>, session_id: &str, timeout: Duration) -> (String, Option<i64>) {
        let deadline = Instant::now() + timeout;
        let mut output = String::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(TerminalEvent::Data(d)) if d.session_id == session_id => output.push_str(&d.data),
                Ok(TerminalEvent::Exit(e)) if e.session_id == session_id => return (output, Some(e.exit_code)),
                Ok(_) => {}
                Err(_) => break,
            }
        }
        (output, None)
    }

    #[cfg(windows)]
    #[test]
    fn real_pty_streams_output_and_reports_exit() {
        let (manager, rx) = collecting_manager();
        let info = manager.create(cmd_spec("w1", &["/d", "/c", "echo conflux-pty-%CONFLUX_PTY_TEST%"])).unwrap();
        assert_eq!(info.state, "running");
        assert!(info.pid > 0);
        let (output, code) = until_exit(&rx, &info.id, Duration::from_secs(20));
        assert!(output.contains("conflux-pty-1"), "unexpected output: {output:?}");
        assert_eq!(code, Some(0));
        assert_eq!(manager.session(&info.id).unwrap().state, "exited");
        assert!(manager.write(&info.id, Some("w1"), b"x").is_err(), "exited sessions take no input");
    }

    #[cfg(windows)]
    #[test]
    fn interactive_session_takes_input_resizes_and_is_killed_on_dispose() {
        let (manager, rx) = collecting_manager();
        let info = manager.create(cmd_spec("w1", &["/d", "/q"])).unwrap();
        manager.resize(&info.id, Some("w1"), 120, 40).unwrap();
        assert_eq!(manager.session(&info.id).unwrap().cols, 120);

        // Scoped to the open workspace: another workspace cannot drive or dispose it.
        assert_eq!(manager.write(&info.id, Some("w2"), b"dir\r\n").unwrap_err().code, "NOT_FOUND");
        assert_eq!(manager.write(&info.id, None, b"dir\r\n").unwrap_err().code, "NOT_FOUND");
        manager.dispose(&info.id, Some("w2"));
        assert!(manager.session(&info.id).is_some());

        manager.write(&info.id, Some("w1"), b"echo typed-%CONFLUX_PTY_TEST%-ok\r\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut seen = String::new();
        while !seen.contains("typed-1-ok") && Instant::now() < deadline {
            if let Ok(TerminalEvent::Data(d)) = rx.recv_timeout(Duration::from_millis(200)) {
                seen.push_str(&d.data);
            }
        }
        assert!(seen.contains("typed-1-ok"), "unexpected output: {seen:?}");

        manager.dispose(&info.id, Some("w1"));
        assert!(manager.session(&info.id).is_none());
        let (_, code) = until_exit(&rx, &info.id, Duration::from_secs(20));
        assert!(code.is_some(), "the killed shell must still report its exit");
        assert_eq!(manager.write(&info.id, Some("w1"), b"x").unwrap_err().code, "NOT_FOUND");
    }

    #[cfg(windows)]
    #[test]
    fn enforces_limit_and_disposes_by_workspace() {
        let (manager, _rx) = collecting_manager();
        let mut w1 = Vec::new();
        for _ in 0..MAX_SESSIONS_PER_WORKSPACE {
            w1.push(manager.create(cmd_spec("w1", &["/d", "/q"])).unwrap());
        }
        let err = manager.create(cmd_spec("w1", &["/d", "/q"])).unwrap_err();
        assert_eq!(err.code, "INVALID_PAYLOAD");
        let other = manager.create(cmd_spec("w2", &["/d", "/q"])).unwrap();

        manager.dispose_where(|s| s.workspace_id == "w2");
        assert!(w1.iter().all(|s| manager.session(&s.id).is_none()));
        assert!(manager.session(&other.id).is_some());
        manager.dispose_all();
        assert!(manager.session(&other.id).is_none());
    }
}
