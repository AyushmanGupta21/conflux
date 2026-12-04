//! Background tasks for long-lived domain services (timers, sockets, sync jobs).
//!
//! Spawns on the Tokio runtime the caller is already running on (IPC handlers, tests) and on
//! Tauri's runtime otherwise (setup, plugin callbacks). The returned handle aborts the task.

use std::future::Future;

use tokio::task::AbortHandle;

pub fn spawn<F>(future: F) -> AbortHandle
where
    F: Future<Output = ()> + Send + 'static,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.spawn(future).abort_handle(),
        Err(_) => tauri::async_runtime::spawn(future).inner().abort_handle(),
    }
}
