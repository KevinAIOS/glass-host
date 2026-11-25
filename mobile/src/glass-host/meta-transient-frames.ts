import {metaFrameLowerBound} from "./meta-frame-time"

export const META_FRAME_OWNER = "aios.perception.bus"
export const META_FRAME_PREFIX = "perception-frame-"
export const isMetaTransientFrameId = (id: string) => /^perception-frame-[0-9a-f]{32}$/.test(id)
const fail = (code: string) => Object.assign(new Error(code), {code})

export type MetaFrameNative = {
  uri: string; bytes: number; width: number; height: number; mime_type?: "image/jpeg" | "video/mp4"
  source: "video_frame" | "native_photo" | "video_recording"; device_id: string; sdk_version: string
  elapsed_ms: number; frame_age_ms: number; frame_capture_elapsed_ms?: number
}
export type MetaTransientPhoto = MetaFrameNative & {id: string; owner: string; captureLowerBoundMs: number}
export interface MetaTransientFramePorts {
  now(): number
  id(): string
  guard(): Promise<string>
  stageUri(id: string): string
  assetUri(id: string): string
  /** Reject a file collision before invoking Native. Never adopt an old file. */
  reserve(id: string): Promise<void>
  capture(owner: string, id: string): Promise<MetaFrameNative>
  retain(id: string, uri: string, bytes: number): Promise<string>
  remove(id: string): Promise<void>
  log?(event: string, detail: Record<string, unknown>): void
  error(error: unknown): void
}
type Entry = {
  id: string; owner: string; request: string; cancelled: boolean; phase: "capturing" | "ready" | "deleting" | "failed"
  pending?: Promise<MetaTransientPhoto>; photo?: MetaTransientPhoto; readers: Set<Promise<void>>
  cleanup?: Promise<void>
}

/** Internal frame-file lifecycle under the existing Meta camera owner. No durable media rows. */
export class MetaTransientFrames {
  private entries = new Map<string, Entry>()
  constructor(private ports: MetaTransientFramePorts) {}

  async capture(owner: string, request: string, signal?: AbortSignal): Promise<MetaTransientPhoto> {
    if (owner !== META_FRAME_OWNER) throw fail("PERMISSION_DENIED")
    if (signal?.aborted) throw fail("OPERATION_CANCELLED")
    for (const entry of [...this.entries.values()]) {
      if (entry.phase === "failed") await this.cleanup(entry).catch(problem => this.ports.error(problem))
    }
    if (signal?.aborted) throw fail("OPERATION_CANCELLED")
    if ([...this.entries.values()].some(entry => entry.owner === owner && entry.request === request)) throw fail("DUPLICATE_REQUEST")
    // Source waits for its previous cleanup. Failed cleanup retains its slot;
    // never create an unbounded pile of files when the filesystem fails.
    if (this.entries.size >= 2) throw fail("STORAGE_FULL")
    const random = this.ports.id()
    if (!/^[0-9a-f]{32}$/.test(random)) throw fail("INVALID_REQUEST")
    const id = META_FRAME_PREFIX + random
    if (this.entries.has(id)) throw fail("DUPLICATE_REQUEST")
    const entry: Entry = {id, owner, request, cancelled: false, phase: "capturing", readers: new Set()}
    this.entries.set(id, entry)
    const task = Promise.resolve().then(async () => {
      let invoked = false, collision = false
      let deviceId: string | undefined
      const live = () => {if (signal?.aborted || entry.cancelled) throw fail("OPERATION_CANCELLED")}
      const guard = async () => {
        live()
        const current = await this.ports.guard()
        if (!current || (deviceId !== undefined && deviceId !== current)) throw fail("GLASSES_IDENTITY_CHANGED")
        deviceId = current
        live()
      }
      try {
        await guard()
        await this.ports.reserve(id)
        live()
        const invokedAt = this.ports.now()
        invoked = true
        const native = await this.ports.capture(owner, id).catch(error => {
          collision = /DUPLICATE_REQUEST/.test(String(error))
          throw error
        })
        live()
        if (native.device_id !== deviceId) throw fail("GLASSES_IDENTITY_CHANGED")
        const uri = native.uri.replace(/^file:\/(?!\/)/, "file:///")
        if (uri !== this.ports.stageUri(id) || native.source !== "video_frame" ||
            (native.mime_type !== undefined && native.mime_type !== "image/jpeg") ||
            !Number.isSafeInteger(native.bytes) || native.bytes <= 0 || native.bytes > 5_000_000 ||
            !Number.isSafeInteger(native.width) || native.width <= 0 || !Number.isSafeInteger(native.height) || native.height <= 0 ||
            !native.device_id || !native.sdk_version || !Number.isFinite(native.frame_age_ms) || native.frame_age_ms < 0)
          throw fail("INVALID_CAPTURE")
        const capturedAt = metaFrameLowerBound(invokedAt, native.frame_capture_elapsed_ms, native.elapsed_ms)
        if (capturedAt === undefined || capturedAt > this.ports.now()) throw fail("INVALID_CAPTURE")
        await guard()
        const retained = await this.ports.retain(id, uri, native.bytes)
        if (retained !== this.ports.assetUri(id)) throw fail("INVALID_CAPTURE")
        await guard()
        const photo: MetaTransientPhoto = {...native, uri: retained, id, owner, captureLowerBoundMs: capturedAt}
        entry.photo = photo
        entry.phase = "ready"
        this.ports.log?.("AIOS_TRANSIENT_FRAME", {id, owner, request, phase: "ready", elapsedMs: this.ports.now() - invokedAt,
          frameAgeMs: this.ports.now() - capturedAt, captureLowerBoundMs: capturedAt, invokedAtMs: invokedAt,
          readyAtMs: this.ports.now(), bytes: native.bytes, deviceId: native.device_id, storage: "transient"})
        return photo
      } catch (error) {
        // A Native DUPLICATE_REQUEST belongs to an existing file, never this call.
        if (!invoked || collision) this.entries.delete(id)
        else {entry.phase = "failed"; await this.cleanup(entry).catch(problem => this.ports.error(problem))}
        throw error
      }
    })
    entry.pending = task
    return task
  }

  /** Hold the registered JPEG until this asynchronous reader completes. */
  async withFile<T>(owner: string, uri: string, reader: () => Promise<T>): Promise<T> {
    const entry = [...this.entries.values()].find(value => value.owner === owner && value.photo?.uri === uri)
    if (!entry || entry.phase !== "ready" || entry.cancelled) throw fail("INVALID_CAPTURE")
    let finish!: () => void
    const reading = new Promise<void>(resolve => {finish = resolve})
    entry.readers.add(reading)
    try {
      const deviceId = await this.ports.guard()
      if (entry.cancelled || deviceId !== entry.photo?.device_id) throw fail("OPERATION_CANCELLED")
      return await reader()
    } finally {entry.readers.delete(reading); finish()}
  }

  async discard(owner: string, id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    if (entry.owner !== owner) throw fail("PERMISSION_DENIED")
    entry.cancelled = true
    if (entry.phase === "capturing") await entry.pending?.catch(() => {})
    if (this.entries.get(id) === entry) await this.cleanup(entry)
  }

  /** Mark all in-flight frames before waiting for Native cancellation/late replies. */
  async cancelOwner(owner: string): Promise<void> {
    const entries = [...this.entries.values()].filter(entry => entry.owner === owner)
    for (const entry of entries) entry.cancelled = true
    const results = await Promise.allSettled(entries.map(entry => this.discard(owner, entry.id)))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), "TRANSIENT_FRAME_CLEANUP_FAILED")
  }

  private cleanup(entry: Entry): Promise<void> {
    if (entry.cleanup) return entry.cleanup
    entry.phase = "deleting"
    const cleanup = Promise.resolve().then(async () => {
      await Promise.all([...entry.readers])
      await this.ports.remove(entry.id)
      this.entries.delete(entry.id)
      this.ports.log?.("AIOS_TRANSIENT_FRAME", {id: entry.id, owner: entry.owner, phase: "discarded", storage: "transient"})
    }).catch(error => {entry.phase = "failed"; throw error}).finally(() => {entry.cleanup = undefined})
    entry.cleanup = cleanup
    return cleanup
  }
}
