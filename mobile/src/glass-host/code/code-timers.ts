/**
 * Phone timers (契约 §5.7). The ledger is on the Hub; the phone only keeps a
 * local deadline per `scheduled` phone timer, in the Host process (not in the
 * App context). At the deadline it claims the timer with `POST .../fire`:
 * 200 → deliver `onTimer` with the Hub's event, 409 → someone else fired it
 * (or it was cancelled), drop. Process death is accepted (Kevin 10-08).
 */
import {codeBase, type Clock, type CodeEvent, type HubRequest, type TimerView} from "./types"

export interface TimerSlot {owner: string; slug: string; mount: {mount_id: string} | null}
export interface CodeTimersDeps {
  request: HubRequest
  clock: Clock
  /** Hub-corrected epoch ms; due times are Hub clock. */
  now(): number
  deliver(slot: TimerSlot, event: CodeEvent): void
  log(slot: TimerSlot, level: "info" | "warn", msg: string, fields?: Record<string, unknown>): void
}

const RETRY_MS = 2000
/** After this the Hub's fallback owns the timer (PHONE_GRACE_MS = 15 s). */
const GRACE_MS = 15_000
const statusOf = (error: unknown) => (error as {status?: number})?.status
const codeOf = (error: unknown) => String((error as {code?: unknown})?.code ?? (error as Error)?.message ?? "")

export class CodeTimers {
  private armed = new Map<string, Map<string, {handle: unknown; due: number}>>()
  constructor(private readonly deps: CodeTimersDeps) {}

  /** Mount reconciliation: exactly the Hub's scheduled phone timers are armed. */
  reconcile(slot: TimerSlot, views: TimerView[]) {
    this.clear(slot.owner)
    for (const view of views) this.track(slot, view)
  }
  /** Any TimerView the Hub returned (schedule / pause / resume / list) updates the local deadline. */
  track(slot: TimerSlot, view: TimerView) {
    this.untrack(slot.owner, view.timer_id)
    if (view.owner_runtime !== "phone" || view.state !== "scheduled" || typeof view.due_at_ms !== "number") return
    this.arm(slot, view.timer_id, view.due_at_ms, 0)
  }
  untrack(owner: string, timerId: string) {
    const entry = this.armed.get(owner)?.get(timerId)
    if (!entry) return
    this.deps.clock.clearTimeout(entry.handle)
    this.armed.get(owner)!.delete(timerId)
  }
  /** Unmount, suspension or reset: local deadlines go, the Hub ledger stays (fallback applies). */
  clear(owner: string) {
    for (const entry of this.armed.get(owner)?.values() ?? []) this.deps.clock.clearTimeout(entry.handle)
    this.armed.delete(owner)
  }
  armedIds(owner: string): string[] {return [...(this.armed.get(owner)?.keys() ?? [])]}

  private arm(slot: TimerSlot, timerId: string, due: number, attempt: number, delayOverride?: number) {
    const delay = delayOverride ?? Math.max(0, due - this.deps.now())
    const handle = this.deps.clock.setTimeout(() => void this.fire(slot, timerId, due, attempt), delay)
    if (!this.armed.has(slot.owner)) this.armed.set(slot.owner, new Map())
    this.armed.get(slot.owner)!.set(timerId, {handle, due})
  }

  private async fire(slot: TimerSlot, timerId: string, due: number, attempt: number) {
    const current = this.armed.get(slot.owner)?.get(timerId)
    if (!current || current.due !== due) return
    const mount = slot.mount
    if (!mount) {this.untrack(slot.owner, timerId); return}
    try {
      const doc = await this.deps.request(`${codeBase(slot.slug)}/code/timers/${encodeURIComponent(timerId)}/fire`, "POST",
        {mount_id: mount.mount_id, fired_at_ms: this.deps.now()}) as {ok?: boolean; event?: CodeEvent}
      if (this.armed.get(slot.owner)?.get(timerId) !== current) return
      this.untrack(slot.owner, timerId)
      if (doc?.ok !== true || !doc.event || doc.event.type !== "timer") {
        this.deps.log(slot, "warn", "timer.fire_invalid", {timer_id: timerId})
        return
      }
      this.deps.deliver(slot, doc.event)
    } catch (error) {
      if (this.armed.get(slot.owner)?.get(timerId) !== current) return
      const code = codeOf(error)
      if (statusOf(error) === 409 && code.includes("TIMER_NOT_DUE")) {
        // Clock skew: the Hub says it is early. Try again shortly.
        this.arm(slot, timerId, due, attempt + 1, 1000)
        return
      }
      if (statusOf(error) === 409 || statusOf(error) === 404) {
        this.untrack(slot.owner, timerId)
        this.deps.log(slot, "info", "timer.not_delivered", {timer_id: timerId, code})
        return
      }
      if (this.deps.now() - due < GRACE_MS) {this.arm(slot, timerId, due, attempt + 1, RETRY_MS); return}
      this.untrack(slot.owner, timerId)
      this.deps.log(slot, "warn", "timer.fire_unreachable", {timer_id: timerId, code})
    }
  }
}
