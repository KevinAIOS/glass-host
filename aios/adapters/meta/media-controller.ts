import type {CapturedMedia, MediaAsset, MediaStore} from "../../platform/media-store"

export type MediaOptions = {
  kind: "recording" | "stream"
  destination?: string
  captureAudio?: boolean
  width?: number
  height?: number
  fps?: number
  bitrate?: number
  maxDurationMs?: number
  maxBytes?: number
  authToken?: string
}
export type MediaStatus = {
  owner?: string; id?: string; kind?: "recording" | "stream"
  state: string; frames?: number; audioBytes?: number; bytes?: number
  durationMs?: number; reconnects?: number; droppedFrames?: number; error?: string | null
}
export interface MediaNativePort {
  cancel(owner: string | null): Promise<void>
  mediaStart(owner: string, id: string, options: MediaOptions): Promise<MediaStatus>
  mediaWait(owner: string, id: string): Promise<CapturedMedia & MediaStatus>
  mediaStop(owner: string, id: string, cancel: boolean): Promise<unknown>
  mediaKeepalive(owner: string, id: string): void
  mediaAudio(owner: string, id: string, base64: string): void
  mediaSnapshot(): MediaStatus
}
export interface MediaDependencies {
  native: MediaNativePort
  store: MediaStore
  id(): string
  authorize(audio: boolean): Promise<void>
  microphone(owner: string, enabled: boolean): void
  listenPcm(fn: (base64: string) => void): () => void
  loadSettings?(): Partial<MediaOptions>
  saveSettings?(settings: Partial<MediaOptions>): void
  interval(fn: () => void, ms: number): () => void
}
type Active = {
  owner: string; key: string; id?: string; options: MediaOptions; cancelled: boolean; finishing: boolean
  ready: Promise<MediaStatus>; done: Promise<MediaAsset | undefined>
  interrupt(error: Error): void
  removeAudio?: () => void; removeHeartbeat?: () => void
}
const fail = (code: string) => Object.assign(new Error(code), {code})

/** All Host, Native App and JS SDK sessions share this owner and durable asset ledger. */
export class MetaMediaController {
  private active?: Active
  private completed = new Map<string, {owner: string; done: Promise<MediaAsset | undefined>}>()
  constructor(private deps: MediaDependencies) {}
  // DAT start allows 25 s and media stop allows 20 s, plus camera lease release.
  // Host deadlines include that native cleanup budget.
  private bounded<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
    let remove = () => {}
    const deadline = new Promise<never>((_, reject) => {
      remove = this.deps.interval(() => reject(fail(code)), ms)
    })
    return Promise.race([work, deadline]).finally(() => remove())
  }
  configure(settings: Partial<MediaOptions>) {
    if (this.active) throw fail("CAMERA_BUSY")
    if ((settings.width !== undefined && settings.width !== 504) || (settings.height !== undefined && settings.height !== 896) ||
      (settings.fps !== undefined && (!Number.isInteger(settings.fps) || settings.fps < 1 || settings.fps > 24)) ||
      (settings.maxDurationMs !== undefined && (!Number.isInteger(settings.maxDurationMs) || settings.maxDurationMs < 1000 || settings.maxDurationMs > 3600000))) throw fail("UNSUPPORTED_OPERATION")
    this.deps.saveSettings?.({...this.deps.loadSettings?.(), ...settings})
  }
  snapshot(): MediaStatus { return this.deps.native.mediaSnapshot() }
  owns(owner: string, key?: string) { return this.active?.owner === owner && (!key || this.active.key === key) }
  diagnostics() { return {mediaOwner: this.active?.owner ?? null, mediaKind: this.active?.options.kind ?? null, startInProgress: !!this.active && !this.active.id} }
  /** Observe this owner's already-running operation without stopping native capture. */
  async wait(owner: string, key: string): Promise<MediaAsset | undefined> {
    const entry = this.completed.get(JSON.stringify([owner, key]))
    if (entry?.owner !== owner) throw fail("MEDIA_NOT_OWNED")
    return entry.done
  }
  async start(owner: string, key: string, options: MediaOptions): Promise<MediaStatus> {
    options = {...this.deps.loadSettings?.(), ...Object.fromEntries(Object.entries(options).filter(([,v]) => v !== undefined))} as MediaOptions
    if (this.active) throw fail("CAMERA_BUSY")
    if (this.completed.has(JSON.stringify([owner, key]))) throw fail("DUPLICATE_MEDIA_ID")
    if (!owner || !key || key.length > 256) throw fail("INVALID_MEDIA_ID")
    let resolve!: (s: MediaStatus) => void, reject!: (e: unknown) => void
    const ready = new Promise<MediaStatus>((yes, no) => { resolve = yes; reject = no })
    let interrupt!: (error: Error) => void
    const interrupted = new Promise<never>((_, no) => { interrupt = no })
    void interrupted.catch(() => {})
    const active: Active = {owner, key, options, cancelled: false, finishing: false, ready, interrupt, done: Promise.resolve(undefined)}
    this.active = active
    const run = async (id: string): Promise<CapturedMedia & MediaStatus> => {
      await Promise.race([this.deps.authorize(options.captureAudio === true), interrupted])
      // Still capture keeps a warm camera lease for fast repeat photos. Transition
      // this owner's lease to video only after authorization and the active-media
      // guard above; an unrelated app's camera must remain untouched.
      await Promise.race([this.bounded(this.deps.native.cancel(owner), 30000, "CAMERA_RELEASE_TIMEOUT"), interrupted])
      if (active.cancelled) throw fail("CANCELLED")
      active.id = id
      active.removeHeartbeat = this.deps.interval(() => this.deps.native.mediaKeepalive(owner, id), 5000)
      if (options.captureAudio) {
        active.removeAudio = this.deps.listenPcm(base64 => { if (!active.cancelled) this.deps.native.mediaAudio(owner, id, base64) })
        this.deps.microphone(owner, true)
      }
      const starting = this.deps.native.mediaStart(owner, id, options)
      void starting.then(() => {
        if (active.finishing || active.cancelled || this.active !== active)
          return this.bounded(this.deps.native.mediaStop(owner, id, true), 30000, "MEDIA_STOP_TIMEOUT")
        return undefined
      }, () => {}).catch(() => console.warn("AIOS_MEDIA_LATE_START_CLEANUP_FAILED"))
      const status = await this.bounded(Promise.race([starting, interrupted]), 45000, "MEDIA_START_TIMEOUT")
      if (active.cancelled) { await this.deps.native.mediaStop(owner, id, true); throw fail("CANCELLED") }
      resolve(status)
      return Promise.race([this.deps.native.mediaWait(owner, id), interrupted])
    }
    active.done = (async () => {
      try {
        if (options.kind === "recording") {
          const capacity = await this.deps.store.capacity()
          if (capacity.remaining < 1024 * 1024) throw fail("STORAGE_FULL")
          options = {...options, maxBytes: Math.min(options.maxBytes ?? 256 * 1024 ** 2, capacity.remaining)}
          const asset = await this.deps.store.capture(owner, `video-${key}`, run)
          if (!active.id) throw fail("DUPLICATE_MEDIA_ID")
          return asset
        }
        await run(this.deps.id())
        return undefined
      } catch (error) {
        reject(error)
        throw error
      } finally {
        active.finishing = true
        // Release local producers even if a native teardown or observer fails.
        let cleanupError: unknown
        for (const cleanup of [active.removeAudio, active.removeHeartbeat,
          active.options.captureAudio ? () => this.deps.microphone(owner, false) : undefined]) {
          try { cleanup?.() } catch (error) { cleanupError ??= error }
        }
        try {
          // Native operations are owner/id scoped; a late completion cannot close another session.
          if (active.id) await this.bounded(this.deps.native.mediaStop(owner, active.id, active.cancelled), 30000, "MEDIA_STOP_TIMEOUT")
        } catch (error) { cleanupError ??= error }
        finally { if (this.active === active) this.active = undefined }
        if (cleanupError) throw cleanupError
      }
    })()
    // Teardown errors stay observable through stop()/wait(), without unhandled background rejections.
    void active.done.catch(() => {})
    this.completed.set(JSON.stringify([owner, key]), {owner, done: active.done})
    while (this.completed.size > 32) this.completed.delete(this.completed.keys().next().value!)
    return ready
  }
  async stop(owner: string, key?: string, cancel = false): Promise<MediaAsset | undefined> {
    const current = this.active
    if (current && this.owns(owner, key)) {
      current.cancelled ||= cancel
      if (cancel) {
        current.interrupt(fail("CANCELLED"))
        const results = await Promise.allSettled([
          current.options.kind === "recording" ? this.deps.store.cancelCaptures(owner) : Promise.resolve(),
          this.bounded(this.deps.native.cancel(owner), 30000, "MEDIA_CANCEL_TIMEOUT"),
          current.done,
        ])
        for (const result of results) if (result.status === "rejected" && !String(result.reason).includes("CANCELLED")) throw result.reason
        return undefined
      }
      else if (current.id) {
        try {
          await this.bounded(this.deps.native.mediaStop(owner, current.id, false), 30000, "MEDIA_STOP_TIMEOUT")
          await this.bounded(current.done, 30000, "MEDIA_FINALIZE_TIMEOUT")
        }
        catch (error) {
          current.interrupt(error instanceof Error ? error : fail("MEDIA_STOP_FAILED"))
          await current.done.catch(() => {})
          throw error
        }
      } else return this.stop(owner, key, true)
      return current.done.catch(error => { if (cancel && String(error).includes("CANCEL")) return undefined; throw error })
    }
    const previous = key ? this.completed.get(JSON.stringify([owner, key])) : undefined
    if (previous?.owner === owner) return previous.done
    throw fail("MEDIA_NOT_OWNED")
  }
  async cancel(owner?: string) {
    const current = this.active
    if (current && (!owner || owner === current.owner)) {
      await this.stop(current.owner, current.key, true).catch(error => {
        if (!String(error).includes("CANCELLED")) throw error
      })
    }
  }
}
