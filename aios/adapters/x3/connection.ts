import {X3Session, type X3Link, type X3Timers} from "./session"
import {X3Error} from "./wire"

/** Own setup and handshake together so route cancellation can close a connecting link.
 * Caller waits for bounded GATT setup and hello only; no photo or audio starts here.
 * Keep this handle until route teardown and await close before replacing the device.
 */
export function createX3Connection(
  link: X3Link & {ready: Promise<void>},
  sessionId: string,
  options: {timeoutMs?: number; timers?: X3Timers; signal?: AbortSignal} = {},
) {
  let session: X3Session
  try {session = new X3Session(link, sessionId, options.timeoutMs, options.timers)}
  catch (error) {
    // The native connection may already be opening when caller validation fails.
    void link.ready.catch(() => {})
    void link.disconnect().catch(() => {})
    throw error
  }
  let closed = false
  const close = (code = "disconnected") => {
    closed = true
    options.signal?.removeEventListener("abort", abort)
    return session.close(code)
  }
  const abort = () => {void close("cancelled").catch(() => {})}
  options.signal?.addEventListener("abort", abort, {once: true})
  if (options.signal?.aborted) abort()
  const ready = link.ready.then(async () => {
    if (closed) throw new X3Error(options.signal?.aborted ? "cancelled" : "disconnected")
    return session.open()
  }).catch(async error => {
    // Preserve the setup failure; cleanup failure remains available on session.cleanupError.
    await close().catch(() => {})
    throw error
  })
  return {session, ready, close}
}
