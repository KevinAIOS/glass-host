/**
 * Phone notification inbox (契约 §5.5): server-side `notify` and the Hub's
 * fallback for unclaimed phone timers. Needs no glasses, mount or lease —
 * it polls whenever the App process is alive and an account is signed in,
 * posts a local system notification, and acknowledges each item once.
 */
import type {Clock, HubRequest, Kv} from "./types"

export type OutboxItem = {item_id: string; slug: string; output_ref: string; kind: "notify"; title?: string; text: string; urgency?: string; open?: string; created_at_ms: number}
export interface CodeOutboxDeps {
  request: HubRequest
  clock: Clock
  kv: Kv
  notify(item: OutboxItem): Promise<"posted" | "discarded">
  /** Only transports that really cancel may hold a long poll. */
  waitEnabled(): boolean
  /** Signed in with a Hub that speaks HTTP. */
  enabled(): boolean
  report(error: unknown): void
}
const STATE_KEY = "aios.code.outbox.v1"
const SEEN_LIMIT = 500
const IDLE_MS = 10_000

export class CodeOutbox {
  private started = false
  private generation = 0
  private timer?: unknown
  private abort?: AbortController
  private failures = 0
  constructor(private readonly deps: CodeOutboxDeps) {}

  start() {
    if (this.started) return
    this.started = true
    this.schedule(0)
  }
  stop() {
    this.started = false
    this.generation++
    this.abort?.abort()
    if (this.timer !== undefined) this.deps.clock.clearTimeout(this.timer)
    this.timer = undefined
  }
  /** Account or Hub changed: the old cursor means nothing to the new one. */
  reset() {
    this.deps.kv.delete(STATE_KEY)
    const running = this.started
    this.stop()
    if (running) this.start()
  }
  private schedule(ms: number) {
    if (!this.started || this.timer !== undefined) return
    const generation = this.generation
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = undefined
      if (generation !== this.generation) return
      void this.pollOnce().then(next => this.schedule(next), error => {
        this.failures = Math.min(this.failures + 1, 5)
        if ((error as {status?: number})?.status !== 401) this.deps.report(error)
        this.schedule((error as {status?: number})?.status === 404 ? 60_000 : 1000 * 2 ** (this.failures - 1))
      })
    }, ms)
  }
  /** One poll; resolves to the delay before the next. */
  async pollOnce(): Promise<number> {
    if (!this.deps.enabled()) return IDLE_MS
    const generation = this.generation
    const state = this.deps.kv.get<{epoch?: string; cursor: number; seen: string[]}>(STATE_KEY) ?? {cursor: 0, seen: []}
    const wait = this.deps.waitEnabled() ? 8000 : 0
    const abort = new AbortController()
    this.abort = abort
    const startedAt = this.deps.clock.now()
    const doc = await this.deps.request(`/api/v1/phone/code/outbox?after=${state.cursor}${wait ? `&wait_ms=${wait}` : ""}`, "GET", undefined,
      {signal: abort.signal, timeoutMs: wait + 6000}) as {items?: OutboxItem[]; cursor?: number; epoch?: string}
    if (generation !== this.generation) return 0
    if (!doc || !Array.isArray(doc.items) || !Number.isSafeInteger(doc.cursor)) throw Object.assign(new Error("Invalid outbox response"), {status: 502})
    this.failures = 0
    // The Hub restarted: its cursors start again from zero. Items in this reply were already
    // handed out by the Hub (§5.5, once only), so they are still shown below, not dropped.
    const restarted = state.epoch !== undefined && doc.epoch !== undefined && doc.epoch !== state.epoch
    const seen = [...state.seen]
    for (const item of doc.items) {
      if (!item || typeof item.item_id !== "string" || typeof item.text !== "string" || seen.includes(item.item_id)) continue
      seen.push(item.item_id)
      if (seen.length > SEEN_LIMIT) seen.splice(0, seen.length - SEEN_LIMIT)
      // Claimed before showing: at most once even if the process dies here.
      this.deps.kv.set(STATE_KEY, {epoch: doc.epoch ?? state.epoch, cursor: state.cursor, seen})
      const outcome = await this.deps.notify(item).catch(error => {this.deps.report(error); return "discarded" as const})
      await this.deps.request(`/api/v1/phone/code/outbox/${encodeURIComponent(item.item_id)}/receipt`, "POST", {state: outcome}).catch(this.deps.report)
    }
    this.deps.kv.set(STATE_KEY, {epoch: doc.epoch ?? state.epoch, cursor: restarted ? 0 : Math.max(state.cursor, Number(doc.cursor)), seen})
    if (restarted) return 0
    const held = this.deps.clock.now() - startedAt >= Math.min(wait, 1000)
    return wait && (doc.items.length || held) ? 0 : wait ? 1000 : 3000
  }
}
