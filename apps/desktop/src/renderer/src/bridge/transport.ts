import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { IpcResult } from "@conflux/ipc";

/**
 * Tauri transport for the CONFLUX bridge. Every request goes through the single `ipc`
 * command; the Rust side only accepts channels it registered and validates each request
 * (the renderer is untrusted). Failures arrive as `IpcResult` errors, never exceptions.
 */
export async function invokeIpc<T>(channel: string, request?: unknown): Promise<IpcResult<T>> {
  try {
    return await invoke<IpcResult<T>>("ipc", { channel, request: request ?? null });
  } catch (error) {
    return {
      ok: false,
      error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) },
    } as IpcResult<T>;
  }
}

/**
 * Subscribes to a backend event; the returned function unsubscribes (safe to call early).
 * `onListening` runs once the subscription is actually registered with the backend.
 */
export function listenIpc(event: string, listener: (payload: unknown) => void, onListening?: () => void): () => void {
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen(event, (e) => listener(e.payload)).then((fn) => {
    if (disposed) {
      fn();
      return;
    }
    unlisten = fn;
    onListening?.();
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}
