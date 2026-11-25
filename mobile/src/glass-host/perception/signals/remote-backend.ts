import type {WakeContext} from "../../../../../contracts/aios/aios-contracts"
import {ContractFailure, contractError, fail, ok, type ContractError, type Result, type StateChanged, type Subscription, type SubscriptionStatus} from "../contracts"
import {validateSubscriptionEvent} from "../validate"
import type {EventListener, StateListener, SubscriptionBackend} from "./backend"

export type InstalledCodeExperience = {slug: string; digest: string; packageName: string; packageDigest: string}
export type PerceptionSourceLease = {lease_id: string; expires_in_ms: number}
export interface RemoteSubscriptionDeps {
  request(path: string, method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown, signal?: AbortSignal): Promise<unknown>
  /** Only transports whose AbortSignal cancels the actual request may wait. */
  waitEnabled?(): boolean
  /** Verified installed release AND local package identity; never infer an Experience from a package name. */
  resolve(owner: string): Promise<InstalledCodeExperience | null>
  onWake(owner: string, context: WakeContext): void | Promise<void>
  onInvalidated?(owners: string[]): void
  onError?(error: unknown): void
  /** Authenticated event receipt only, before handler execution. Metadata-only observer. */
  onRealityReceipt?(delivery: unknown, lease: string, notificationOnly: boolean, receivedAt: number): void
  now?(): number
  pollMs?: number
  timers?: {setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void}
  // ---- code Experiences (代码型 Experience 契约 §5.1) ----
  /** SDK version this Host runs (`host_sdk` in PUT mount). */
  hostSdk?: string
  /** PUT mount succeeded; `code` (mount_id, timers, pending lifecycle) is present for code Experiences. */
  onMounted?(owner: string, result: {mount_id?: string; code?: unknown}): void
  /** True when this owner's Reality events go to code handlers instead of wake/event. */
  isCode?(owner: string): boolean
  /** A Reality event (wake / event / segment / utterance) for a code Experience, with the Hub epoch and source lease as its cursor scope. */
  onReality?(owner: string, event: Record<string, unknown>, epoch: string): void | {accepted: boolean; reason?: string}
  /** A `type:"code"` event (tool, timer, peer, lifecycle, output) for this slug. */
  onCode?(slug: string, event: unknown): void
  /** The Hub process restarted (`epoch` changed): sequences start again. */
  onEpoch?(epoch: string): void
}

type Mount = InstalledCodeExperience & {owner: string; lease_id: string; generation: number; ownerVersion: number; run_id?: string; mount_id?: string; subscriptions: SubscriptionStatus[]}
const ROOT = "/api/v1/phone/perception"
const enc = encodeURIComponent
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const stale = () => new ContractFailure(contractError("aios.error.permission_denied", "Phone source or Experience binding changed"))
const invalid = () => new ContractFailure(contractError("aios.error.invalid_payload", "Invalid phone perception response"))
const pathFor = (slug: string) => `${ROOT}/experiences/${enc(slug)}`

function status(value: unknown): SubscriptionStatus {
  const s = object(value)
  if (!s || typeof s.subscription_id !== "string" || !["active", "paused", "suspended"].includes(String(s.state)) ||
    !["manifest", "runtime"].includes(String(s.origin)) || !["developer", "prompt", "agent"].includes(String(s.written_by)) ||
    !["signal", "semantic"].includes(String(s.kind)) || typeof s.created_at !== "number") throw invalid()
  return {...s} as unknown as SubscriptionStatus
}
function statuses(value: unknown): SubscriptionStatus[] {
  if (!Array.isArray(value)) throw invalid()
  return value.map(status)
}
function resultError(value: unknown): ContractError | undefined {
  const doc = object(value), error = object(doc?.error)
  if (doc?.ok === false && error && typeof error.code === "string" && typeof error.message === "string")
    return {...error, retryable: error.retryable === true} as ContractError
  return undefined
}

/** Authenticated phone transport. No local signal evaluation or synthetic place/event data. */
export class RemoteSubscriptionBackend implements SubscriptionBackend {
  private readonly mounts = new Map<string, Mount>()
  private readonly ownerVersions = new Map<string, number>()
  private readonly mounting = new Map<string, Promise<Result<SubscriptionStatus[]>>>()
  private readonly beginning = new Map<string, {requestId: string; promise: Promise<Result<{run_id: string}>>}>()
  private readonly eventListeners = new Set<EventListener>()
  private readonly stateListeners = new Set<StateListener>()
  private lease: (PerceptionSourceLease & {expiresAt: number}) | null = null
  private sourceFlight?: Promise<PerceptionSourceLease | null>
  private polling?: Promise<void>
  private pollAbort?: AbortController
  private waitMs = 8000
  private nextPollMs = 1000
  private pollFailures = 0
  private timer?: unknown
  private started = false
  private generation = 0
  private cursor = 0
  private epoch = ""
  private readonly now: () => number
  private readonly timers: NonNullable<RemoteSubscriptionDeps["timers"]>

  constructor(private readonly deps: RemoteSubscriptionDeps) {
    this.now = deps.now ?? Date.now
    this.timers = deps.timers ?? {setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>)}
  }
  onEvent(listener: EventListener) {this.eventListeners.add(listener); return () => {this.eventListeners.delete(listener)}}
  onStateChanged(listener: StateListener) {this.stateListeners.add(listener); return () => {this.stateListeners.delete(listener)}}
  currentSource(): PerceptionSourceLease | null {
    return this.lease && this.lease.expiresAt > this.now() ? {lease_id: this.lease.lease_id, expires_in_ms: this.lease.expiresAt - this.now()} : null
  }

  /** A token/account/connection change discards authority immediately; no old subscriptions are replayed. */
  reset() {
    const owners = [...this.mounts.keys()]
    this.generation++
    this.pollAbort?.abort()
    this.pollAbort = undefined
    this.waitMs = 8000
    this.nextPollMs = this.deps.pollMs ?? 1000
    this.pollFailures = 0
    this.lease = null
    this.cursor = 0
    this.epoch = ""
    this.mounts.clear()
    this.mounting.clear()
    this.beginning.clear()
    this.sourceFlight = undefined
    // Keep single-flight until the aborted transport has actually settled.
    this.deps.onInvalidated?.(owners)
  }
  start() {
    if (this.started) return
    this.started = true
    this.schedule(0)
  }
  close() {
    this.started = false
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
    this.reset()
  }
  private schedule(ms: number) {
    if (this.timer !== undefined) return
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined
      const generation = this.generation
      void this.poll().catch(error => {if (generation === this.generation) this.deps.onError?.(error)}).finally(() => {
        if (this.started) this.schedule(this.nextPollMs)
      })
    }, ms)
  }

  async source(): Promise<PerceptionSourceLease | null> {
    const current = this.currentSource()
    if (current) return current
    if (this.sourceFlight) return this.sourceFlight
    const generation = this.generation
    const flight = (async () => {
      const doc = object(await this.request(`${ROOT}/source`, "GET"))
      if (generation !== this.generation) throw stale()
      if (doc?.source === null) {if (this.lease) this.reset(); return null}
      const source = object(doc?.source)
      if (!source || typeof source.lease_id !== "string" || !source.lease_id || typeof source.expires_in_ms !== "number" || !Number.isFinite(source.expires_in_ms) || source.expires_in_ms <= 0) throw invalid()
      if (this.lease && this.lease.lease_id !== source.lease_id) this.reset()
      this.lease = {lease_id: source.lease_id, expires_in_ms: source.expires_in_ms, expiresAt: this.now() + source.expires_in_ms}
      return this.currentSource()
    })()
    this.sourceFlight = flight
    try {return await flight} finally {if (this.sourceFlight === flight) this.sourceFlight = undefined}
  }

  async mount(owner: string): Promise<Result<SubscriptionStatus[]>> {
    const pending = this.mounting.get(owner)
    if (pending) return pending
    const ownerVersion = this.ownerVersions.get(owner) ?? 0
    const generation = this.generation
    const flight = (async (): Promise<Result<SubscriptionStatus[]>> => {
      try {
        const binding = await this.deps.resolve(owner)
        if (generation !== this.generation || ownerVersion !== (this.ownerVersions.get(owner) ?? 0)) throw stale()
        if (!binding || binding.packageName !== owner || !binding.packageDigest || !binding.digest)
          return fail("aios.error.permission_denied", "Only a verified installed code Experience can subscribe")
        const source = await this.source()
        if (!source || generation !== this.generation || ownerVersion !== (this.ownerVersions.get(owner) ?? 0)) throw stale()
        const previous = this.mounts.get(owner)
        if (previous && this.sameBinding(previous, binding) && previous.lease_id === source.lease_id) return ok([...previous.subscriptions])
        if ([...this.mounts.values()].some(m => m.slug === binding.slug && m.owner !== owner))
          return fail("aios.error.permission_denied", "Ambiguous Experience package binding")
        const doc = await this.request(`${pathFor(binding.slug)}/mount`, "PUT", {lease_id: source.lease_id, digest: binding.digest,
          package_name: binding.packageName, package_digest: binding.packageDigest, ...(this.deps.hostSdk ? {host_sdk: this.deps.hostSdk} : {})})
        if (generation !== this.generation || ownerVersion !== (this.ownerVersions.get(owner) ?? 0) || this.currentSource()?.lease_id !== source.lease_id) throw stale()
        const error = resultError(doc)
        if (error) return {ok: false, error}
        const value = object(doc)
        if (value?.ok !== true) throw invalid()
        const subscriptions = statuses(value.subscriptions)
        const mountId = typeof value.mount_id === "string" ? value.mount_id : undefined
        this.mounts.set(owner, {...binding, owner, generation, ownerVersion, lease_id: source.lease_id, subscriptions, ...(mountId ? {mount_id: mountId} : {})})
        this.deps.onMounted?.(owner, {...(mountId ? {mount_id: mountId} : {}), ...(value.code !== undefined ? {code: value.code} : {})})
        return ok([...subscriptions])
      } catch (error) {return this.failure(error)}
    })()
    this.mounting.set(owner, flight)
    try {return await flight} finally {if (this.mounting.get(owner) === flight) this.mounting.delete(owner)}
  }

  async subscribe(owner: string, subscription: Subscription, _context: {grantedManifestPermissions: readonly string[]}): Promise<Result<SubscriptionStatus>> {
    return this.operation(owner, async mount => {
      const doc = await this.request(`${pathFor(mount.slug)}/subscriptions`, "POST", {lease_id: mount.lease_id, subscription})
      return this.saveResult(mount, doc)
    })
  }
  async pause(owner: string, id: string, forMs?: number): Promise<Result<SubscriptionStatus>> {
    return this.operation(owner, async mount => this.saveResult(mount,
      await this.request(`${pathFor(mount.slug)}/subscriptions/${enc(id)}/pause`, "POST", {lease_id: mount.lease_id, ...(forMs !== undefined ? {for_ms: forMs} : {})}), "developer"))
  }
  async resume(owner: string, id: string): Promise<Result<SubscriptionStatus>> {
    return this.operation(owner, async mount => this.saveResult(mount,
      await this.request(`${pathFor(mount.slug)}/subscriptions/${enc(id)}/resume`, "POST", {lease_id: mount.lease_id}), "developer"))
  }
  async unsubscribe(owner: string, id: string): Promise<Result<void>> {
    return this.operation(owner, async mount => {
      const doc = await this.request(`${pathFor(mount.slug)}/subscriptions/${enc(id)}?lease_id=${enc(mount.lease_id)}`, "DELETE")
      this.assertCurrent(mount)
      const error = resultError(doc)
      if (error) return {ok: false, error}
      if (object(doc)?.ok !== true) throw invalid()
      const previous = mount.subscriptions.find(s => s.subscription_id === id)
      mount.subscriptions = mount.subscriptions.filter(s => s.subscription_id !== id)
      if (previous) this.changed(mount.owner, previous, "removed", "developer")
      return ok(undefined)
    })
  }
  async list(owner: string): Promise<SubscriptionStatus[]> {
    const result = await this.operation(owner, async mount => {
      const doc = object(await this.request(`${pathFor(mount.slug)}/subscriptions?lease_id=${enc(mount.lease_id)}`, "GET"))
      this.assertCurrent(mount)
      const error = resultError(doc)
      if (error) return {ok: false, error}
      mount.subscriptions = statuses(doc?.subscriptions)
      return ok([...mount.subscriptions])
    })
    if (!result.ok) throw new ContractFailure(result.error)
    return result.value
  }
  /** The code Experience mount_id of the current mount (§5.1), if any. */
  mountId(owner: string): string | null {
    const mount = this.mounts.get(owner)
    return mount && mount.lease_id === this.currentSource()?.lease_id ? mount.mount_id ?? null : null
  }
  runId(owner: string): string | null {
    const mount = this.mounts.get(owner)
    return mount && mount.lease_id === this.currentSource()?.lease_id ? mount.run_id ?? null : null
  }
  async beginRun(owner: string, requestId: string): Promise<Result<{run_id: string}>> {
    if (!requestId) return fail("aios.error.invalid_payload", "A code run request_id is required")
    const pending = this.beginning.get(owner)
    if (pending) return pending.requestId === requestId ? pending.promise : fail("aios.error.permission_denied", "Another code run is starting")
    const version = this.ownerVersions.get(owner) ?? 0
    const generation = this.generation
    const promise = this.operation(owner, async mount => {
      if (generation !== this.generation || version !== (this.ownerVersions.get(owner) ?? 0)) throw stale()
      const doc = await this.request(`${pathFor(mount.slug)}/runs`, "POST", {lease_id: mount.lease_id, request_id: requestId})
      const error = resultError(doc)
      if (error) return {ok: false, error}
      const runId = object(doc)?.run_id
      if (object(doc)?.ok !== true || typeof runId !== "string" || !runId) throw invalid()
      try {
        if (generation !== this.generation || version !== (this.ownerVersions.get(owner) ?? 0)) throw stale()
        this.assertCurrent(mount)
      } catch (error) {
        // Creation already happened remotely. Retire only that returned run with
        // its original lease, including when cached authority merely expired.
        // Best-effort compensation adds no wait to normal foreground launches.
        void this.request(`${pathFor(mount.slug)}/runs/${enc(runId)}?lease_id=${enc(mount.lease_id)}`, "DELETE")
          .then(doc => {const failure = resultError(doc); if (failure) throw new ContractFailure(failure)})
          .catch(cleanupError => this.deps.onError?.(cleanupError))
        throw error
      }
      mount.run_id = runId
      return ok({run_id: runId})
    })
    this.beginning.set(owner, {requestId, promise})
    try {return await promise} finally {if (this.beginning.get(owner)?.promise === promise) this.beginning.delete(owner)}
  }
  /** Stopping execution ends runtime subscriptions; approved manifest wake subscriptions stay armed. */
  removeOwner(owner: string) {void this.endRun(owner).catch(error => this.deps.onError?.(error))}
  async endRun(owner: string) {
    const mount = this.mounts.get(owner)
    const ownerVersion = (this.ownerVersions.get(owner) ?? 0) + 1
    this.ownerVersions.set(owner, ownerVersion)
    this.beginning.delete(owner)
    this.mounting.delete(owner)
    if (!mount) return
    const runtime = mount.subscriptions.filter(s => s.origin === "runtime")
    const next = {...mount, ownerVersion, subscriptions: mount.subscriptions.filter(s => s.origin === "manifest")}
    delete next.run_id
    this.mounts.set(owner, next)
    for (const subscription of runtime) this.changed(owner, subscription, "removed", "experience_stopped")
    if (mount.run_id) {
      await this.request(`${pathFor(mount.slug)}/runs/${enc(mount.run_id)}?lease_id=${enc(mount.lease_id)}`, "DELETE")
    } else {
      for (const subscription of runtime)
        await this.request(`${pathFor(mount.slug)}/subscriptions/${enc(subscription.subscription_id)}?lease_id=${enc(mount.lease_id)}`, "DELETE")
    }
  }
  async unmount(owner: string) {
    const mount = this.mounts.get(owner)
    this.ownerVersions.set(owner, (this.ownerVersions.get(owner) ?? 0) + 1)
    this.mounts.delete(owner)
    this.mounting.delete(owner)
    this.beginning.delete(owner)
    if (mount) await this.request(`${pathFor(mount.slug)}/mount?lease_id=${enc(mount.lease_id)}`, "DELETE")
  }

  /** Single-flight polling; cursor/lease checks make late replies and repeated events harmless. */
  async poll(): Promise<void> {
    if (this.polling) return this.polling
    const generation = this.generation
    const flight = this.pollOnce()
    this.polling = flight
    try {await flight} catch (error) {
      if (generation === this.generation) {
        this.pollFailures = Math.min(this.pollFailures + 1, 4)
        this.nextPollMs = Math.min(8000, 1000 * 2 ** (this.pollFailures - 1))
      }
      throw error
    } finally {if (this.polling === flight) this.polling = undefined}
  }
  private async pollOnce() {
    this.nextPollMs = this.deps.pollMs ?? 1000
    const source = await this.source()
    // Poll with no mount too: a server-side code Experience speaks through this long poll (code output
    // pushes need no mount), and the Hub only pushes them to a phone that is polling (契约 §5.4).
    if (!source) return
    const generation = this.generation
    const waitMs = this.deps.waitEnabled?.() === false ? 0 : this.waitMs
    const abort = new AbortController(), requestedAt = this.now(), previousCursor = this.cursor
    this.pollAbort = abort
    let doc: Record<string, unknown> | undefined
    let receivedAt = 0
    try {
      doc = object(await this.request(`${ROOT}/events?lease_id=${enc(source.lease_id)}&after=${this.cursor}${waitMs ? `&wait_ms=${waitMs}` : ""}`, "GET", undefined, abort.signal))
      receivedAt = performance.now()
    } finally {if (this.pollAbort === abort) this.pollAbort = undefined}
    if (generation !== this.generation || this.currentSource()?.lease_id !== source.lease_id) return
    // A restarted Hub numbers events from 1 again: start over instead of waiting past the old cursor.
    const epoch = typeof doc?.epoch === "string" ? doc.epoch : ""
    if (epoch && epoch !== this.epoch) {
      const restarted = this.epoch !== ""
      this.epoch = epoch
      if (restarted) {
        this.cursor = 0
        this.deps.onEpoch?.(epoch)
        // Code events in this reply were already claimed by the Hub (§3.5): still deliver them.
        for (const value of Array.isArray(doc?.events) ? doc.events : []) {
          const event = object(value)
          if (event?.type === "code" && typeof event.experience === "string") this.deps.onCode?.(event.experience, event.code_event)
        }
        this.nextPollMs = 0
        return
      }
    }
    if (!doc || !Array.isArray(doc.events) || !Number.isSafeInteger(doc.cursor) || Number(doc.cursor) < this.cursor) throw invalid()
    if (waitMs) this.waitMs = doc.wait_supported === true && Number.isSafeInteger(doc.wait_max_ms) && Number(doc.wait_max_ms) > 0
      ? Math.min(8000, Number(doc.wait_max_ms)) : 0
    for (const value of doc.events) {
      const event = object(value)
      if (!event || !Number.isSafeInteger(event.sequence) || Number(event.sequence) <= this.cursor) continue
      if (Number(event.sequence) > Number(doc.cursor)) throw invalid()
      this.cursor = Number(event.sequence)
      if (event.type === "reality_timing") {
        const diagnostic = object(event.event)
        if (diagnostic?.experience === event.experience) {
          try {this.deps.onRealityReceipt?.(diagnostic, source.lease_id, true, receivedAt)} catch { /* metadata only */ }
        }
        continue
      }
      if (event.type === "code") {
        // Delivered once by the Hub; output pushes may arrive without a mount of that slug.
        if (typeof event.experience === "string") this.deps.onCode?.(event.experience, event.code_event)
        continue
      }
      const delivery = object(object(event.event)?.rr_delivery)
      if (delivery && delivery.experience === event.experience) {
        try {this.deps.onRealityReceipt?.(delivery, source.lease_id, false, receivedAt)} catch { /* diagnostics never interrupt delivery */ }
      }
      const mount = [...this.mounts.values()].find(m => m.slug === event.experience)
      const materials = object(object(event.event)?.rr_delivery)?.phase === "supplement"
      if (materials && (!mount || !this.deps.isCode?.(mount.owner) || (event.run_id ?? null) !== (mount.run_id ?? null))) {
        this.deps.onError?.(new Error("REALITY_MATERIALS_UNSUPPORTED_OR_STALE_RUN"))
        continue
      }
      if (mount && this.deps.isCode?.(mount.owner)) {
        if (!["wake", "event", "segment", "utterance"].includes(String(event.type))) continue
        const binding = await this.deps.resolve(mount.owner)
        if (generation !== this.generation || this.currentSource()?.lease_id !== source.lease_id) return
        if (!binding || !this.sameBinding(mount, binding) || this.mounts.get(mount.owner) !== mount) continue
        // Sequence numbers belong to the source Runtime, which is replaced on reconnect
        // without restarting the Hub. Keep durable replay protection within that source.
        const admitted = this.deps.onReality?.(mount.owner, event, JSON.stringify([this.epoch, source.lease_id]))
        if (materials && admitted?.accepted !== true) this.deps.onError?.(new Error("REALITY_MATERIALS_NOT_ADMITTED"))
        continue
      }
      if (!mount || (event.type !== "wake" && event.type !== "event")) continue
      const parsed = validateSubscriptionEvent(event.event)
      if (!parsed.ok) continue
      const binding = await this.deps.resolve(mount.owner)
      if (generation !== this.generation || this.currentSource()?.lease_id !== source.lease_id) return
      if (!binding || !this.sameBinding(mount, binding) || this.mounts.get(mount.owner) !== mount) continue
      if (event.type === "wake") await this.deps.onWake(mount.owner, {schema_version: "v1alpha", start_reason: "subscription", event: parsed.value})
      else for (const listener of this.eventListeners) listener(mount.owner, parsed.value)
      if (generation !== this.generation) return
    }
    this.cursor = Number(doc.cursor)
    this.pollFailures = 0
    // Fast empty/duplicate responses must not spin, even if a proxy/server
    // incorrectly advertises waiting. Normal held polls and new events reconnect.
    if (waitMs && this.waitMs && (this.cursor > previousCursor || this.now() - requestedAt >= Math.min(waitMs, 1000))) this.nextPollMs = 0
  }

  private sameBinding(a: InstalledCodeExperience, b: InstalledCodeExperience) {
    return a.slug === b.slug && a.digest === b.digest && a.packageName === b.packageName && a.packageDigest === b.packageDigest
  }
  private assertCurrent(mount: Mount) {
    if (mount.generation !== this.generation || this.mounts.get(mount.owner) !== mount || this.currentSource()?.lease_id !== mount.lease_id) throw stale()
  }
  private async operation<T>(owner: string, work: (mount: Mount) => Promise<Result<T>>): Promise<Result<T>> {
    try {
      const mounted = await this.mount(owner)
      if (!mounted.ok) return mounted
      const mount = this.mounts.get(owner)
      if (!mount) throw stale()
      return await work(mount)
    } catch (error) {return this.failure(error)}
  }
  private saveResult(mount: Mount, doc: unknown, reason?: StateChanged["reason"]): Result<SubscriptionStatus> {
    this.assertCurrent(mount)
    const error = resultError(doc)
    if (error) return {ok: false, error}
    if (object(doc)?.ok !== true) throw invalid()
    const next = status(object(doc)?.subscription)
    const previous = mount.subscriptions.find(s => s.subscription_id === next.subscription_id)
    mount.subscriptions = [...mount.subscriptions.filter(s => s.subscription_id !== next.subscription_id), next]
    if (previous && previous.state !== next.state) this.changed(mount.owner, previous, next.state, reason)
    return ok(next)
  }
  private changed(owner: string, previous: SubscriptionStatus, to: StateChanged["to"], reason?: StateChanged["reason"]) {
    const event: StateChanged = {schema_version: "v1alpha", subscription_id: previous.subscription_id, from: previous.state, to, at: this.now(), ...(reason ? {reason} : {})}
    for (const listener of this.stateListeners) listener(owner, event)
  }
  private async request(path: string, method: Parameters<RemoteSubscriptionDeps["request"]>[1], body?: unknown, signal?: AbortSignal) {
    const generation = this.generation
    try {return await this.deps.request(path, method, body, signal)} catch (error) {
      const e = error as {status?: number; statusCode?: number; message?: string; detail?: string}
      if (generation === this.generation && (e?.status === 401 || e?.statusCode === 401 || `${e?.message ?? ""} ${e?.detail ?? ""}`.includes("REALITY_SOURCE_EXPIRED"))) this.reset()
      throw error
    }
  }
  private failure(error: unknown): Result<never> {
    return error instanceof ContractFailure ? {ok: false, error: error.error} : fail("aios.error.internal", error instanceof Error ? error.message : "Phone perception request failed", {retryable: true})
  }
}
