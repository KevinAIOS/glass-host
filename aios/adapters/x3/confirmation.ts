import type {X3Timers} from "./session"
import {X3Error} from "./wire"

/** Human confirmation is a bounded UI gate, never proof of device authorization.
 * The encrypted GATT server still checks its own owner after this resolves.
 */
export function waitForX3Confirmation(
  show: (proceed: () => void, cancel: () => void) => void,
  signal: AbortSignal,
  timers: X3Timers,
): Promise<void> {
  if (signal.aborted) return Promise.reject(new X3Error("cancelled"))
  return new Promise((resolve, reject) => {
    let done = false
    const settle = (error?: X3Error) => {
      if (done) return
      done = true
      timers.clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      if (error) reject(error); else resolve()
    }
    const abort = () => settle(new X3Error("cancelled"))
    const timer = timers.setTimeout(() => settle(new X3Error("timeout")), 60000)
    signal.addEventListener("abort", abort, {once: true})
    try {show(() => settle(), abort)} catch {settle(new X3Error("confirmation_unavailable"))}
  })
}
