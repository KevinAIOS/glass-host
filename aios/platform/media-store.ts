import {isBlockedServiceHost} from "./network-policy"
import {
  assetSchema,
  stateSchema,
  mediaIdSchema as id,
  type MediaState as State,
  type MediaAsset,
  type OutboxJob,
} from "../packages/glass-contract/src/media-state"
export type {MediaAsset, OutboxJob} from "../packages/glass-contract/src/media-state"

export type CapturedMedia = Pick<
  MediaAsset,
  "uri" | "bytes" | "width" | "height" | "source" | "device_id" | "sdk_version" | "elapsed_ms" | "frame_age_ms"
> & Partial<Pick<MediaAsset, "mime_type">>
export interface MediaIO {
  load(): Promise<unknown | null>
  save(state: State): Promise<void>
  importCapture(id: string, uri: string, expectedBytes: number, mimeType?: MediaAsset["mime_type"]): Promise<string>
  remove(id: string): Promise<void>
  exists(id: string): Promise<boolean>
  upload(job: OutboxJob, asset: MediaAsset, signal: AbortSignal): Promise<number>
}
const failure = (code: string) => Object.assign(new Error(code), {code})

// Explicitly saved media lasts until deletion. A finite number keeps the v1
// on-phone index readable by older APKs (Infinity would serialize as null).
export const SAVED_MEDIA_EXPIRES_AT = Number.MAX_SAFE_INTEGER
// These internal owners wrote temporary inference frames in older builds.
// Current perception/look capture uses the separate transient-file lifecycle.
export const isTransientMediaOwner = (owner: string) =>
  owner === "aios.perception.bus" || owner.startsWith("aios.runtime.look.")

// MediaState rows contain only scalar fields. Copy every row and limits so
// rollback and durable IO snapshots remain independent without JSON round-trips.
const copyState = (state: State): State => ({
  ...state,
  assets: state.assets.map(asset => ({...asset})),
  requests: state.requests.map(request => ({...request})),
  jobs: state.jobs.map(job => ({...job})),
  limits: {...state.limits},
})

/** Durable local assets and opt-in delivery. An interrupted capture is never automatically repeated. */
export class MediaStore {
  private state: State = {
    version: 1,
    assets: [],
    requests: [],
    jobs: [],
    limits: {max_bytes: 64 * 1024 ** 2, max_assets: 500, ttl_ms: 7 * 86400000},
  }
  private ready: Promise<void> | null = null
  private serial: Promise<unknown> = Promise.resolve()
  private captures = new Map<string, Promise<MediaAsset>>()
  private uploads = new Map<string, AbortController>()
  private deliveryGeneration = 0
  private draining: Promise<void> | null = null
  /** Successful physical deletions in this process; persisted tombstones still protect idempotency. */
  private removedFiles = new Set<string>()
  private committed = 0
  private listeners = new Set<() => void>()
  constructor(private io: MediaIO, private uuid: () => string, private now: () => number = Date.now) {}
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  private transaction<T>(fn: () => Promise<T>): Promise<T> {
    const guarded = async () => {
      const before = copyState(this.state)
      const revision = this.committed
      try {
        return await fn()
      } catch (error) {
        if (revision === this.committed) this.state = before
        throw error
      }
    }
    const next = this.serial.then(guarded, guarded)
    this.serial = next.catch(() => {})
    return next
  }
  private async commit() {
    await this.io.save(copyState(this.state))
    this.committed++
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        /* Observers cannot undo a durable commit. */
      }
    }
  }
  start(): Promise<void> {
    if (this.ready) return this.ready
    const loading = this.transaction(async () => {
      const stored = await this.io.load()
      if (stored !== null) this.state = stateSchema.parse(stored)
      for (const request of this.state.requests)
        if (request.state === "capturing") {
          request.state = "failed"
          request.error = "HOST_RESTARTED"
        }
      for (const job of this.state.jobs) if (job.state === "sending") {
        job.state = job.attempts >= 5 ? "failed" : "pending"
        job.error = "HOST_RESTARTED"
      }
      for (const asset of this.state.assets) {
        if (asset.deleted) continue
        if (!(await this.io.exists(asset.id))) asset.deleted = true
        // Keep surviving saved files before prune sees their old seven-day TTL.
        // Tombstones and missing files are never revived; legacy frames still expire.
        else if (!isTransientMediaOwner(asset.owner)) asset.expires_at = SAVED_MEDIA_EXPIRES_AT
      }
      for (const job of this.state.jobs)
        if (
          ["pending", "sending", "failed"].includes(job.state) &&
          !this.state.assets.some((a) => a.id === job.asset_id && !a.deleted)
        ) {
          job.state = "cancelled"
          job.error = "ASSET_MISSING"
        }
      await this.commit()
      for (const request of this.state.requests) if (request.state !== "complete") await this.io.remove(request.id)
    })
    this.ready = loading.catch(error => {
      this.ready = null
      throw error
    })
    return this.ready
  }
  /** Owner-bound chunk lookup: no global prune/commit or copying unrelated assets. */
  async get(assetId: string, owner: string): Promise<MediaAsset | undefined> {
    await this.start()
    if (!owner) return undefined
    const asset = this.state.assets.find(a => a.id === assetId && a.owner === owner)
    return asset && !asset.deleted && asset.expires_at > this.now() ? {...asset} : undefined
  }
  async list(owner?: string): Promise<MediaAsset[]> {
    await this.start()
    await this.prune()
    return this.state.assets.filter((a) => !a.deleted && (!owner || a.owner === owner)).map((a) => ({...a}))
  }
  async jobs(owner?: string): Promise<OutboxJob[]> {
    await this.start()
    await this.prune()
    return this.state.jobs.filter((j) => !owner || j.owner === owner).map((j) => ({...j}))
  }
  async capture(owner: string, key: string, producer: (id: string) => Promise<CapturedMedia>): Promise<MediaAsset> {
    const identity = JSON.stringify([owner, key])
    const existing = this.captures.get(identity)
    if (existing) return existing
    const task = this.captureOnce(owner, key, producer)
    this.captures.set(identity, task)
    try {
      return await task
    } finally {
      if (this.captures.get(identity) === task) this.captures.delete(identity)
    }
  }
  private async captureOnce(owner: string, key: string, producer: (id: string) => Promise<CapturedMedia>) {
    await this.start()
    await this.prune()
    const request = await this.transaction(async () => {
      const old = this.state.requests.find((r) => r.owner === owner && r.key === key)
      if (old) return old
      const assets = this.state.assets.filter((a) => !a.deleted)
      if (
        assets.length >= this.state.limits.max_assets ||
        assets.reduce((n, a) => n + a.bytes, 0) >= this.state.limits.max_bytes
      )
        throw failure("STORAGE_FULL")
      if (this.state.requests.length >= 10000) throw failure("REQUEST_LEDGER_FULL")
      const next: State["requests"][number] = {id: id.parse(this.uuid()), owner, key, state: "capturing"}
      this.state.requests.push(next)
      await this.commit()
      return next
    })
    if (request.state === "complete") {
      const asset = this.state.assets.find((a) => a.id === request.id && !a.deleted)
      if (!asset) throw failure("ASSET_DELETED")
      return {...asset}
    }
    if (request.state !== "capturing") throw failure(request.error ?? request.state.toUpperCase())
    try {
      const result = await producer(request.id)
      return await this.transaction(async () => {
        const current = this.state.requests.find((r) => r.id === request.id)
        if (current?.state !== "capturing") throw failure("CANCELLED")
        const asset = assetSchema.parse({
          ...result,
          id: request.id,
          owner,
          request_key: key,
          mime_type: result.mime_type ?? "image/jpeg",
          created_at: this.now(),
          expires_at: isTransientMediaOwner(owner) ? this.now() + this.state.limits.ttl_ms : SAVED_MEDIA_EXPIRES_AT,
          deleted: false,
        })
        const live = this.state.assets.filter((a) => !a.deleted)
        if (
          live.length >= this.state.limits.max_assets ||
          live.reduce((n, a) => n + a.bytes, asset.bytes) > this.state.limits.max_bytes
        )
          throw failure("STORAGE_FULL")
        asset.uri = await this.io.importCapture(asset.id, asset.uri, asset.bytes, asset.mime_type)
        this.state.assets.push(asset)
        current.state = "complete"
        await this.commit()
        return {...asset}
      })
    } catch (error) {
      try {
        await this.transaction(async () => {
          const current = this.state.requests.find((r) => r.id === request.id)
          if (current?.state === "capturing") {
            current.state = "failed"
            current.error = error instanceof Error ? error.message : "CAPTURE_FAILED"
          }
          await this.commit()
        })
      } finally {
        await this.io.remove(request.id)
      }
      throw error
    }
  }
  async cancelCaptures(owner?: string) {
    await this.start()
    await this.transaction(async () => {
      for (const r of this.state.requests)
        if ((!owner || r.owner === owner) && r.state === "capturing") {
          r.state = "cancelled"
          r.error = "CANCELLED"
        }
      await this.commit()
    })
  }
  async remove(assetId: string, owner?: string) {
    await this.start()
    await this.transaction(async () => {
      const asset = this.state.assets.find((a) => a.id === assetId && (!owner || a.owner === owner))
      if (!asset) throw failure("ASSET_NOT_FOUND")
      asset.deleted = true
      for (const job of this.state.jobs)
        if (job.asset_id === assetId && job.state !== "sent") {
          job.state = "cancelled"
          this.uploads.get(job.id)?.abort()
        }
      await this.commit()
      await this.io.remove(asset.id)
      this.removedFiles.add(asset.id)
    })
  }
  async capacity() {
    await this.start()
    await this.prune()
    return {limits: {...this.state.limits}, remaining: this.state.limits.max_bytes - this.state.assets.filter(a => !a.deleted).reduce((n, a) => n + a.bytes, 0)}
  }
  async configure(limits: State["limits"]) {
    await this.start()
    await this.transaction(async () => {
      this.state.limits = stateSchema.shape.limits.parse(limits)
      await this.commit()
    })
  }
  async enqueue(assetId: string, destination: string, owner?: string): Promise<OutboxJob> {
    const url = new URL(destination)
    if (
      url.username ||
      url.password ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      )
    )
      throw failure("INVALID_DESTINATION")
    if (isBlockedServiceHost(url.hostname)) throw failure("HOSTED_STORAGE_DISABLED")
    await this.start()
    await this.prune()
    return this.transaction(async () => {
      const asset = this.state.assets.find((a) => a.id === assetId && !a.deleted && (!owner || owner === a.owner))
      if (!asset) throw failure("ASSET_NOT_FOUND")
      const previous = this.state.jobs.find(
        (j) => j.asset_id === assetId && j.destination === url.href && !["cancelled", "expired"].includes(j.state),
      )
      if (previous) return {...previous}
      const job: OutboxJob = {
        id: id.parse(this.uuid()),
        asset_id: assetId,
        owner: asset.owner,
        destination: url.href,
        state: "pending",
        attempts: 0,
        next_at: this.now(),
        // Delivery has its own retry window. Expiring it must not erase a saved photo.
        expires_at: Math.min(asset.expires_at, this.now() + this.state.limits.ttl_ms),
      }
      if (this.state.jobs.length >= 10000) {
        // Deleted media cannot be retried. Retire only its terminal history when
        // space is needed; keep live assets' idempotency records and active work.
        const live = new Set(this.state.assets.filter(a => !a.deleted).map(a => a.id))
        this.state.jobs = this.state.jobs.filter(j =>
          live.has(j.asset_id) || j.state === "pending" || j.state === "sending")
      }
      if (this.state.jobs.length >= 10000) throw failure("OUTBOX_FULL")
      this.state.jobs.push(job)
      await this.commit()
      return {...job}
    })
  }
  async prune() {
    await this.start()
    await this.transaction(async () => {
      const expired = this.state.assets.filter((a) => !a.deleted && a.expires_at <= this.now())
      for (const a of expired) a.deleted = true
      let dirty = expired.length > 0
      for (const j of this.state.jobs)
        if (["pending", "sending", "failed"].includes(j.state) && j.expires_at <= this.now()) {
          j.state = "expired"
          this.uploads.get(j.id)?.abort()
          dirty = true
        }
      if (dirty) await this.commit()
      // Retry failed or interrupted removals, once. Never re-delete every historical
      // perception frame before each capture (four Native file operations per tombstone).
      for (const a of this.state.assets.filter((a) => a.deleted && !this.removedFiles.has(a.id))) {
        await this.io.remove(a.id)
        this.removedFiles.add(a.id)
      }
    })
  }
  drain(): Promise<void> {
    if (this.draining) return this.draining
    const work = this.drainOnce(this.deliveryGeneration)
    this.draining = work.finally(() => { this.draining = null })
    return this.draining
  }
  private async drainOnce(generation: number): Promise<void> {
    await this.start()
    await this.prune()
    // A result-index write can fail after HTTP finished (for example ENOSPC).
    // With one drain at a time, any remaining sending entry is orphaned.
    await this.transaction(async () => {
      let changed = false
      for (const job of this.state.jobs) if (job.state === "sending" && !this.uploads.has(job.id)) {
        job.state = job.attempts >= 5 ? "failed" : "pending"
        job.error = "DELIVERY_INTERRUPTED"
        changed = true
      }
      if (changed) await this.commit()
    })
    const pending = this.state.jobs.filter(j => j.state === "pending" && j.next_at <= this.now()).map(j => j.id)
    for (const jobId of pending) {
      if (generation !== this.deliveryGeneration) break
      const job = await this.transaction(async () => {
        const job = this.state.jobs.find(j => j.id === jobId)
        if (!job || job.state !== "pending" || generation !== this.deliveryGeneration) return
        job.state = "sending"
        job.attempts++
        await this.commit()
        return {...job}
      })
      if (!job) continue
      const asset = this.state.assets.find((a) => a.id === job.asset_id && !a.deleted)
      if (!asset) continue
      const abort = new AbortController()
      this.uploads.set(job.id, abort)
      let onAbort: () => void = () => {}
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(failure("CANCELLED"))
        abort.signal.addEventListener("abort", onAbort, {once: true})
      })
      let status = 0,
        message = "NETWORK_ERROR"
      try {
        if (generation !== this.deliveryGeneration) abort.abort()
        if (abort.signal.aborted) await cancelled
        status = await Promise.race([this.io.upload({...job}, {...asset}, abort.signal), cancelled])
        message = `HTTP_${status}`
      } catch (error) {
        message = error instanceof Error ? error.message : message
      } finally {
        abort.signal.removeEventListener("abort", onAbort)
        this.uploads.delete(job.id)
      }
      await this.transaction(async () => {
        const job = this.state.jobs.find((j) => j.id === jobId)
        // A cancelled job's deleted-media history may already have been retired.
        if (!job || job.state !== "sending") return
        if (abort.signal.aborted) {
          job.state = "cancelled"
          job.error = "CANCELLED"
        } else if (status >= 200 && status < 300) {
          job.state = "sent"
          delete job.error
        } else {
          job.error = message
          job.state =
            job.attempts >= 5 || (status >= 400 && status < 500 && ![408, 429].includes(status)) ? "failed" : "pending"
          job.next_at = this.now() + Math.min(300000, 1000 * 2 ** job.attempts)
        }
        await this.commit()
      })
    }
  }
  async retry(jobId: string) {
    await this.start()
    await this.prune()
    await this.transaction(async () => {
      const job = this.state.jobs.find((j) => j.id === jobId)
      if (!job || !(["failed", "pending"].includes(job.state) || (job.state === "cancelled" && job.error === "CANCELLED")) ||
          !this.state.assets.some(a => a.id === job.asset_id && !a.deleted)) throw failure("JOB_NOT_RETRYABLE")
      job.state = "pending"
      job.next_at = this.now()
      job.attempts = 0
      await this.commit()
    })
  }
  stop() {
    this.deliveryGeneration++
    for (const controller of this.uploads.values()) controller.abort()
  }
  async cancelDelivery() {
    this.stop()
    await this.start()
    await this.transaction(async () => {
      for (const job of this.state.jobs) if (["pending", "sending"].includes(job.state)) {
        job.state = "cancelled"
        job.error = "CANCELLED"
      }
      await this.commit()
    })
  }
}
