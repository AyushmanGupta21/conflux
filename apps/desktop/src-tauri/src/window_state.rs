//! Main-window bounds persistence (port of `windows/windowManager.ts`, `state/windowState*.ts`,
//! `windows/boundsSafety.ts`). `<data>/window-state.json` holds `{x, y, width, height,
//! isMaximized}` in logical pixels; a saved position is only reused if enough of the window would
//! be visible on a connected monitor (a display may have been unplugged).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Runtime, WebviewWindow, WindowEvent};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self { x: -1, y: -1, width: 1280, height: 800, is_maximized: false }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

const MIN_VISIBLE_OVERLAP_PX: f64 = 100.0;
const PERSIST_DEBOUNCE: Duration = Duration::from_millis(300);

fn overlap_area(a: Rect, b: Rect) -> f64 {
    let w = ((a.x + a.width).min(b.x + b.width) - a.x.max(b.x)).max(0.0);
    let h = ((a.y + a.height).min(b.y + b.height) - a.y.max(b.y)).max(0.0);
    w * h
}

/// True when at least a 100×100 px area of `rect` lies on some display.
pub fn is_rect_visible_on_any_display(rect: Rect, displays: &[Rect]) -> bool {
    displays.iter().any(|d| overlap_area(rect, *d) >= MIN_VISIBLE_OVERLAP_PX * MIN_VISIBLE_OVERLAP_PX)
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join("window-state.json")
}

pub fn read(path: &Path) -> WindowState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
        .filter(|s| s.width > 0 && s.height > 0)
        .unwrap_or_default()
}

pub fn write(path: &Path, state: &WindowState) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(state).unwrap_or_default())?;
    std::fs::rename(tmp, path)
}

/// Logical bounds of every connected monitor.
pub fn display_rects<R: Runtime>(app: &tauri::AppHandle<R>) -> Vec<Rect> {
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let scale = m.scale_factor();
            let pos = m.position().to_logical::<f64>(scale);
            let size = m.size().to_logical::<f64>(scale);
            Rect { x: pos.x, y: pos.y, width: size.width, height: size.height }
        })
        .collect()
}

/// Whether the persisted position can be reused on the current displays.
pub fn has_safe_position(state: &WindowState, displays: &[Rect]) -> bool {
    state.x >= 0
        && state.y >= 0
        && is_rect_visible_on_any_display(
            Rect { x: f64::from(state.x), y: f64::from(state.y), width: f64::from(state.width), height: f64::from(state.height) },
            displays,
        )
}

/// The window's current state. Uses the client-area origin (`inner_position`): with the
/// frameless window Windows keeps invisible resize borders outside the visible edge, so the
/// visible window — what the user placed, and what the renderer sees as `screenX/screenY` —
/// starts there, matching the Electron app's state files.
///
/// Must not run inside a window-event callback: window getters called while the event loop is
/// dispatching that event deadlock the main thread (seen on maximize).
fn current<R: Runtime>(window: &WebviewWindow<R>, previous: WindowState) -> Option<WindowState> {
    let maximized = window.is_maximized().ok()?;
    if maximized || window.is_minimized().unwrap_or(false) {
        // Keep the last normal bounds so un-maximizing restores them.
        return Some(WindowState { is_maximized: maximized, ..previous });
    }
    let scale = window.scale_factor().ok()?;
    let pos = window.inner_position().ok()?.to_logical::<f64>(scale);
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    Some(WindowState {
        x: pos.x.round() as i32,
        y: pos.y.round() as i32,
        width: size.width.round().max(1.0) as u32,
        height: size.height.round().max(1.0) as u32,
        is_maximized: false,
    })
}

/// After the window was created at the saved position (which places its *outer* frame there),
/// shifts it so the visible client area starts at the saved point instead.
pub fn align_client_origin<R: Runtime>(window: &WebviewWindow<R>, saved: &WindowState) {
    let (Ok(outer), Ok(inner), Ok(scale)) = (window.outer_position(), window.inner_position(), window.scale_factor()) else { return };
    let (dx, dy) = (inner.x - outer.x, inner.y - outer.y);
    if dx == 0 && dy == 0 {
        return;
    }
    let target = tauri::LogicalPosition::new(f64::from(saved.x), f64::from(saved.y)).to_physical::<i32>(scale);
    let _ = window.set_position(tauri::PhysicalPosition::new(target.x - dx, target.y - dy));
}

/// Saves bounds after moves/resizes (debounced, read off the main thread) and the last known
/// state when the window closes.
pub fn track<R: Runtime>(window: &WebviewWindow<R>, path: PathBuf, initial: WindowState) {
    let last = Arc::new(parking_lot::Mutex::new(initial));
    let generation = Arc::new(AtomicU64::new(0));
    let handle = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
            // No window getters here (see `current`): persist what the last update recorded.
            generation.fetch_add(1, Ordering::SeqCst);
            let _ = write(&path, &last.lock());
            return;
        }
        if !matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
            return;
        }
        let ticket = generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (handle, path, last, generation) = (handle.clone(), path.clone(), last.clone(), generation.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(PERSIST_DEBOUNCE).await;
            if generation.load(Ordering::SeqCst) != ticket {
                return;
            }
            let previous = *last.lock();
            // Getters block on the event loop: run them on a blocking thread, never the loop's own.
            let Ok(Some(state)) = tauri::async_runtime::spawn_blocking(move || current(&handle, previous)).await else { return };
            if generation.load(Ordering::SeqCst) != ticket {
                return;
            }
            *last.lock() = state;
            let _ = write(&path, &state);
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRIMARY: Rect = Rect { x: 0.0, y: 0.0, width: 1920.0, height: 1080.0 };

    #[test]
    fn visibility_matches_the_electron_rules() {
        assert!(is_rect_visible_on_any_display(Rect { x: 100.0, y: 100.0, width: 800.0, height: 600.0 }, &[PRIMARY]));
        assert!(is_rect_visible_on_any_display(Rect { x: 1800.0, y: 900.0, width: 800.0, height: 600.0 }, &[PRIMARY]));
        assert!(!is_rect_visible_on_any_display(Rect { x: 5000.0, y: 5000.0, width: 800.0, height: 600.0 }, &[PRIMARY]));
        assert!(!is_rect_visible_on_any_display(Rect { x: 1915.0, y: 1075.0, width: 800.0, height: 600.0 }, &[PRIMARY]));
        let second = Rect { x: 1920.0, y: 0.0, width: 1920.0, height: 1080.0 };
        assert!(is_rect_visible_on_any_display(Rect { x: 2000.0, y: 100.0, width: 800.0, height: 600.0 }, &[PRIMARY, second]));
    }

    /// The multi-monitor case `tests/windowsDesktop.e2e.spec.ts` asserted against the Electron
    /// `boundsSafety` module (TASK-WIN-001): a window on a secondary display stays visible while
    /// that display is attached and counts as off-screen once it is disconnected.
    #[test]
    fn window_on_disconnected_secondary_display_is_off_screen() {
        let secondary = Rect { x: 1920.0, y: 0.0, width: 2560.0, height: 1440.0 };
        let window = Rect { x: 2000.0, y: 100.0, width: 1200.0, height: 800.0 };
        assert!(is_rect_visible_on_any_display(window, &[PRIMARY, secondary]));
        assert!(!is_rect_visible_on_any_display(window, &[PRIMARY]));
    }

    #[test]
    fn state_roundtrips_and_bad_files_fall_back_to_defaults() {
        let dir = std::env::temp_dir().join(format!("conflux-ws-{}", uuid::Uuid::new_v4()));
        let path = state_path(&dir);
        assert_eq!(read(&path), WindowState::default());
        let saved = WindowState { x: 50, y: 60, width: 900, height: 700, is_maximized: true };
        write(&path, &saved).unwrap();
        assert_eq!(read(&path), saved);
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"isMaximized\": true"), "same JSON shape as the Electron app: {raw}");
        std::fs::write(&path, b"{ not json").unwrap();
        assert_eq!(read(&path), WindowState::default());
        assert!(!has_safe_position(&WindowState { x: 99999, ..saved }, &[PRIMARY]));
        assert!(has_safe_position(&saved, &[PRIMARY]));
        let _ = std::fs::remove_dir_all(dir);
    }
}
