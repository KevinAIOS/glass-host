import type {X3Candidate} from "./host-port"
import type {X3Discovery} from "./discovery"
import type {X3Timers} from "./session"
import {X3Error} from "./wire"

/** Adapts bounded native scan to PlatformPort's batch discovery without choosing a peer.
 * Keep candidates for the later explicit pair command. System bond is not glasses consent.
 */
type Discovery = Pick<X3Discovery, "start" | "stop" | "dispose" | "snapshot" | "bondSelected">
export class X3PairingFlow {
  private scan?: Discovery
  private cancelScan?: () => void
  private epoch = 0
  constructor(private create: () => Discovery, private timers: X3Timers) {}
  async discover(signal: AbortSignal): Promise<X3Candidate[]> {
    const closing = this.stop(), epoch = this.epoch
    await closing
    if (signal.aborted || epoch !== this.epoch) throw new X3Error("cancelled")
    const scan = this.create(); this.scan = scan
    let removeWait = () => {}
    const abort = () => {void scan.dispose().catch(() => {})}
    signal.addEventListener("abort", abort, {once: true})
    try {
      await scan.start()
      if (signal.aborted) throw new X3Error("cancelled")
      await new Promise<void>((resolve, reject) => {
        const timer = this.timers.setTimeout(resolve, 10000)
        const cancel = () => {this.timers.clearTimeout(timer); reject(new X3Error("cancelled"))}
        this.cancelScan = cancel
        signal.addEventListener("abort", cancel, {once: true})
        if (signal.aborted) cancel()
        // The native scanner also has its own deadline; this is the batch collection window.
        const finish = () => {signal.removeEventListener("abort", cancel); if (this.cancelScan === cancel) this.cancelScan = undefined}
        // Cleanup of this listener is performed by the outer finally through the stored closure.
        removeWait = finish
      })
      await scan.stop()
      if (signal.aborted || this.scan !== scan) throw new X3Error("cancelled")
      return [...scan.snapshot()]
    } catch (error) {await scan.dispose().catch(() => {}); throw error}
    finally {signal.removeEventListener("abort", abort); removeWait()}
  }
  async bond(candidate: X3Candidate, signal: AbortSignal) {
    if (signal.aborted) throw new X3Error("cancelled")
    const scan = this.scan
    if (!scan?.snapshot().some(value => value.id === candidate.id)) throw new X3Error("candidate_not_found")
    let rejectCancellation: (error: Error) => void = () => {}
    const cancelled = new Promise<never>((_, reject) => {rejectCancellation = reject})
    const abort = () => {void scan.dispose().catch(() => {}); rejectCancellation(new X3Error("cancelled"))}
    signal.addEventListener("abort", abort, {once: true})
    try {
      await Promise.race([scan.bondSelected(candidate.id), cancelled])
      if (signal.aborted || this.scan !== scan) throw new X3Error("cancelled")
    } finally {signal.removeEventListener("abort", abort)}
  }
  async stop() {
    ++this.epoch
    this.cancelScan?.(); this.cancelScan = undefined
    const scan = this.scan; this.scan = undefined
    await scan?.dispose()
  }
}
