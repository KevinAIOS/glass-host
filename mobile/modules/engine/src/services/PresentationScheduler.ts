import type {PresentationMode} from "../../../miniapp/src/modules/interaction"

export interface PresentationOutcome {
  status: "displayed" | "blocked" | "unsupported"
  degraded?: boolean
  dropped?: string[]
  reason?: string
}
export interface PresentationFrame<T> {
  value: T
  id: string
  mode: PresentationMode
  urgency: "normal" | "urgent"
  durationMs?: number
}
interface Entry<T> {
  frame: PresentationFrame<T>
  expires: number
  order: number
  resolve?: (value: PresentationOutcome) => void
}
/** One focus and one bounded latest frame per app, shared by JS and Binder consumers. */
export class PresentationScheduler<T> {
  private entries = new Map<string, Entry<T>>()
  private owner: string | null = null
  private preferred: string | null = null
  private order = 0
  private timer: number | null = null
  private expiry: number | null = null
  private generation = 0
  private sending = false
  constructor(
    private io: {
      now(): number
      later(fn: () => void, ms: number): number
      cancel(id: number): void
      send(name: string, value: T): Promise<PresentationOutcome>
      clear(): void
      changed(previous: string | null, current: string | null): void
    },
  ) {}
  focus() {
    return this.owner
  }
  snapshot() {
    return {
      owner: this.owner,
      preferred: this.preferred,
      retained: this.entries.size,
      pending: [...this.entries.values()].filter((v) => v.resolve).length,
      sending: this.sending,
      timer: this.timer !== null,
      expiry: this.expiry !== null,
    }
  }
  private setOwner(value: string | null) {
    if (this.owner === value) return
    const previous = this.owner
    this.owner = value
    this.generation++
    this.io.changed(previous, value)
  }
  private rank(name: string, entry: Entry<T>) {
    // Host-selected foreground wins; app urgency cannot impersonate system priority.
    return name === this.preferred
      ? 3
      : entry.frame.mode !== "developer_managed" && entry.frame.urgency === "urgent"
      ? 2
      : 1
  }
  private choose() {
    const now = this.io.now()
    for (const [name, entry] of this.entries)
      if (entry.expires <= now) {
        entry.resolve?.({status: "blocked", reason: "expired"})
        this.entries.delete(name)
      }
    const sorted = [...this.entries].sort(
      (a, b) => this.rank(b[0], b[1]) - this.rank(a[0], a[1]) || a[1].order - b[1].order,
    )
    const winner = sorted[0]?.[0] ?? null
    const previous = this.owner
    this.setOwner(winner)
    if (!winner && previous) this.io.clear()
    this.armExpiry()
    return previous !== winner
  }
  private armExpiry() {
    if (this.expiry !== null) this.io.cancel(this.expiry)
    this.expiry = null
    const deadline = Math.min(...[...this.entries.values()].map((e) => e.expires))
    if (Number.isFinite(deadline))
      this.expiry = this.io.later(() => {
        this.expiry = null
        if (this.choose()) this.schedule()
      }, Math.max(1, deadline - this.io.now()))
  }
  /** Only Host lifecycle/user navigation calls this; apps cannot claim another app's focus. */
  select(name: string | null) {
    this.preferred = name
    if (this.choose()) this.schedule()
  }
  submit(name: string, frame: PresentationFrame<T>): Promise<PresentationOutcome> {
    if (!this.entries.has(name) && this.entries.size >= 32)
      return Promise.resolve({status: "blocked", reason: "app limit"})
    const old = this.entries.get(name)
    old?.resolve?.({status: "blocked", reason: "superseded"})
    return new Promise((resolve) => {
      const duration = frame.durationMs ?? (frame.mode === "developer_managed" ? Infinity : 5000)
      this.entries.set(name, {frame, expires: this.io.now() + duration, order: old?.order ?? ++this.order, resolve})
      this.choose()
      if (this.owner !== name) {
        resolve({status: "blocked", reason: "focus held; latest frame retained until expiry or release"})
        this.entries.get(name)!.resolve = undefined
      }
      this.schedule()
    })
  }
  release(name: string) {
    const entry = this.entries.get(name)
    entry?.resolve?.({status: "blocked", reason: "app released"})
    this.entries.delete(name)
    if (this.preferred === name) this.preferred = null
    this.generation++
    if (this.choose()) this.schedule()
    if (!this.entries.size && this.timer !== null) {
      this.io.cancel(this.timer)
      this.timer = null
    }
  }
  private schedule() {
    if (this.timer !== null || this.sending || !this.owner) return
    this.timer = this.io.later(() => {
      this.timer = null
      void this.flush()
    }, 50)
  }
  private async flush() {
    this.choose()
    const name = this.owner,
      entry = name ? this.entries.get(name) : undefined
    if (!name || !entry) return
    const generation = this.generation
    this.sending = true
    try {
      const result = await this.io.send(name, entry.frame.value)
      if (this.entries.get(name) === entry && this.owner === name && generation === this.generation) {
        entry.resolve?.(result)
        entry.resolve = undefined
        if (result.status !== "displayed") this.release(name)
      } else entry.resolve?.({status: "blocked", reason: "session or focus changed"})
    } catch {
      entry.resolve?.({status: "blocked", reason: "device delivery failed"})
      entry.resolve = undefined
      if (this.entries.get(name) === entry) this.release(name)
    } finally {
      this.sending = false
      if (this.owner && (this.owner !== name || this.entries.get(name) !== entry)) this.schedule()
    }
  }
  shutdown() {
    for (const name of [...this.entries.keys()]) this.release(name)
    if (this.timer !== null) this.io.cancel(this.timer)
    if (this.expiry !== null) this.io.cancel(this.expiry)
    this.timer = this.expiry = null
  }
}
