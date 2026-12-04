/**
 * Every IPC handler returns an `IpcResult` instead of throwing across the
 * process boundary — raw Error objects lose their prototype (and can leak
 * stack traces/paths) when they cross contextBridge/structured-clone.
 */
export type IpcErrorCode =
  | "INVALID_PAYLOAD"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INTERNAL_ERROR";

export interface IpcError {
  code: IpcErrorCode;
  message: string;
}

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: IpcError };

export function ipcOk<T>(data: T): IpcResult<T> {
  return { ok: true, data };
}

export function ipcErr(code: IpcErrorCode, message: string): IpcResult<never> {
  return { ok: false, error: { code, message } };
}

/**
 * A handler throws this to surface a specific, safe-to-display message and
 * code to the renderer (e.g. "this folder no longer exists"). Anything
 * else a handler throws is treated as unexpected and collapsed into a
 * generic INTERNAL_ERROR by `registerIpcHandlers` — so a raw error's
 * message or stack never reaches the renderer by accident.
 */
export class IpcHandlerError extends Error {
  constructor(
    message: string,
    public readonly code: IpcErrorCode = "INTERNAL_ERROR",
  ) {
    super(message);
    this.name = "IpcHandlerError";
  }
}
