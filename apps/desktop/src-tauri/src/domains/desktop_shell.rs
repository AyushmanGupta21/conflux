//! Desktop integrations from the Electron main process (port of `tray/trayController.ts`,
//! `notifications/notify.ts` + `security/notificationPrivacy.ts`, `windows/powerService.ts`).
//!
//! - **Tray**: icon with "Open CONFLUX" / "Quit"; a left click focuses the window.
//!   [`set_tray_status`] updates the tooltip.
//! - **Notifications**: [`notify`] raises a native toast for an approved event type only,
//!   after the notification-privacy sanitiser (secrets redacted, code collapsed, body capped)
//!   when that setting is on. Rust-side only: the renderer has no notification permission.
//! - **Power**: a resume after sleep/hibernate is detected as a wall-clock jump between
//!   5-second ticks (Tauri has no power-monitor API) and emitted as `system:powerResume`
//!   `{ resumedAt }`, which the workbench uses to refresh the explorer.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use super::security::privacy::sanitize_notification;
use crate::db::now_ms;

pub const TRAY_ID: &str = "conflux-tray";

/// Event types allowed to raise an OS notification (TASK-WIN-008).
pub const APPROVED_NOTIFICATION_TYPES: [&str; 6] =
    ["deepLink:received", "agent:completed", "agent:failed", "conflict:detected", "verification:failed", "permission:required"];

const POWER_TICK: Duration = Duration::from_secs(5);
/// A wall-clock gap this much longer than a tick means the machine was asleep.
const SLEEP_GAP: Duration = Duration::from_secs(30);

static STOP: AtomicBool = AtomicBool::new(false);

pub fn init(app: &AppHandle) {
    if let Err(e) = build_tray(app) {
        log::warn!("system tray unavailable: {e}");
    }
    start_power_monitor(app.clone());
}

pub fn shutdown(_app: &AppHandle) {
    STOP.store(true, Ordering::SeqCst);
}

// ------------------------------------------------------------------ tray

fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// A flat 16×16 grey icon for when the bundle has no window icon.
fn placeholder_icon() -> Image<'static> {
    Image::new_owned([130u8, 130, 130, 255].repeat(16 * 16), 16, 16)
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "tray-open", "Open CONFLUX", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &separator, &quit])?;
    let icon = app.default_window_icon().map(|i| i.clone().to_owned()).unwrap_or_else(placeholder_icon);
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("CONFLUX — Ready")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => focus_main(app),
            // Exits through `RunEvent::Exit`, which stops child processes and clears the crash marker.
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                focus_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// Sets the tray tooltip to `CONFLUX — <status>`.
pub fn set_tray_status(app: &AppHandle, status: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(format!("CONFLUX — {status}")));
    }
}

// ------------------------------------------------------------------ notifications

/// Shows a native notification for an approved `kind`; returns whether one was shown.
pub fn notify(app: &AppHandle, kind: &str, title: &str, body: &str) -> bool {
    if !APPROVED_NOTIFICATION_TYPES.contains(&kind) {
        log::warn!("[notifications] blocked unapproved notification type: {kind}");
        return false;
    }
    let privacy = super::security::privacy_settings(app).notification_privacy_enabled;
    let safe = sanitize_notification(privacy, title, body);
    match app.notification().builder().title(safe.title).body(safe.body).show() {
        Ok(()) => true,
        Err(e) => {
            log::warn!("notification not shown: {e}");
            false
        }
    }
}

// ------------------------------------------------------------------ power

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PowerResume {
    resumed_at: i64,
}

/// True when the wall clock advanced far more than the tick: the process was suspended.
pub fn is_resume_gap(elapsed: Duration) -> bool {
    elapsed > POWER_TICK + SLEEP_GAP
}

fn start_power_monitor(app: AppHandle) {
    let spawned = std::thread::Builder::new().name("conflux-power".into()).spawn(move || {
        let mut last = SystemTime::now();
        while !STOP.load(Ordering::SeqCst) {
            std::thread::sleep(POWER_TICK);
            let now = SystemTime::now();
            if let Ok(elapsed) = now.duration_since(last) {
                if is_resume_gap(elapsed) {
                    log::info!("system resumed after ~{}s asleep", elapsed.as_secs());
                    if let Err(e) = app.emit_to("main", "system:powerResume", PowerResume { resumed_at: now_ms() }) {
                        log::warn!("emit system:powerResume failed: {e}");
                    }
                }
            }
            last = now;
        }
    });
    if let Err(e) = spawned {
        log::warn!("power monitor not started: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_detection_ignores_normal_ticks() {
        assert!(!is_resume_gap(Duration::from_secs(5)));
        assert!(!is_resume_gap(Duration::from_secs(20)), "a busy machine is not a sleep");
        assert!(is_resume_gap(Duration::from_secs(600)));
    }

    #[test]
    fn placeholder_icon_is_16px_rgba() {
        let icon = placeholder_icon();
        assert_eq!((icon.width(), icon.height(), icon.rgba().len()), (16, 16, 16 * 16 * 4));
    }

    #[test]
    fn only_approved_types_notify() {
        assert!(APPROVED_NOTIFICATION_TYPES.contains(&"agent:failed"));
        assert!(!APPROVED_NOTIFICATION_TYPES.contains(&"marketing:promo"));
    }
}
