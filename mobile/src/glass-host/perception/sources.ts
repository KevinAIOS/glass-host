/**
 * Frame sources for the perception bus.
 *
 * `GlassFrameSource` is the only place that takes continuous pictures from the
 * selected glasses. While at least one subscriber wants video it keeps the
 * camera session warm (Meta DAT keeps one StreamSession open and `snapshot`
 * returns its freshest frame), and releases it when the last subscriber leaves.
 * Every captured file is read once and discarded: at 2 fps a day would
 * otherwise leave 170 000 JPEGs on the phone.
 *
 * `FixtureFrameSource` replays canned frames for tests and for development
 * without glasses.
 */
import type {PerceptionFrame} from "./bus"
import type {AvCoordination} from "./av-coordination"

const failure = (code: string) => Object.assign(new Error(code), {code})

export interface GlassFrameDeps {
  now(): number
  /** Capture owner name registered with the photo coordinator and the Meta native layer. */
  owner: string
  isMeta(): boolean
  capabilities(): Promise<{connected: boolean; camera: boolean; simultaneousAudioVideo: boolean; deviceId: string}>
  /** Why continuous video cannot start right now (e.g. the glasses microphone is in use on a device that cannot do both), or null. */
  conflict(): string | null
  /**
   * Meta, seeing and hearing at once: whether the glasses' HFP microphone is wanted (the
   * resident assistant or an Activity listens) and whether its route is recording. Absent:
   * the stream is started without ordering it after HFP.
   */
  hfp?(): {wanted: boolean; ready: boolean}
  /** Records camera/audio ordering without controlling microphone or device capabilities. */
  av?: AvCoordination
  sleep?(ms: number): Promise<void>
  /** Meta: keep the DAT stream session open for this long. */
  warmup(owner: string, durationMs: number, signal?: AbortSignal, requestedFps?: number): Promise<void>
  takePhoto(owner: string, requestId: string, signal?: AbortSignal): Promise<{requestId: string; photoUrl: string; size: number; width?: number; height?: number; frameAgeMs?: number; captureLowerBoundMs?: number; deviceId?: string}>
  /** Release the camera lease held under `owner`. */
  release(owner: string): Promise<void>
  readBase64(url: string): Promise<string>
  /** Remove a captured asset from the media ledger and disk. */
  discard(assetId: string, owner: string): Promise<void>
  frameDiff(url: string): Promise<number | undefined>
  resetFrameDiff(): void
  id(): string
  error(error: unknown): void
  log?(event: string, detail: Record<string, unknown>): void
}

export const MAX_FRAME_BYTES = 5_000_000
/** Meta's idle timer closes the session after 30 s; renew the warm-up well before that. */
const WARM_RENEW_MS = 20_000
const WARM_DURATION_MS = 60_000
/** How long a stream start waits for HFP to be ready before starting anyway (seeing goes on). */
export const HFP_WAIT_MS = 4000
/** At most one ordered restart of a running stream in this window. */
export const STREAM_RESTART_GAP_MS = 30_000

export interface FrameSource {
  setWanted(wanted: boolean, continuous?: boolean, requestedFps?: number): void
  /** JPEG readiness does not finish the capture or release its file from continuous analysis. */
  capture(ready?: (frame: PerceptionFrame) => void): Promise<PerceptionFrame>
  close(): Promise<void>
}

export class GlassFrameSource implements FrameSource {
  private wanted = false
  private continuous = true
  private requestedFps = 2
  private generation = 0
  private captureAbort?: AbortController
  private inFlight = new Set<Promise<void>>()
  /** At most one completed frame's temporary-file cleanup is outstanding. */
  private cleanup?: Promise<void>
  private warmAt?: number
  private held = false
  /** The running stream started after HFP was ready (DAT's documented order). */
  private streamHfp = false
  /** When the last ordered (HFP-first) stream start began; restarts wait STREAM_RESTART_GAP_MS after it. */
  private lastOrdered = Number.NEGATIVE_INFINITY
  /**
   * Optional look at the capture file before it is discarded (Reality layer 2
   * decodes it natively instead of round-tripping base64). Failures never
   * fail the capture.
   */
  tap: ((url: string, capturedAt: number) => Promise<void>) | null = null
  constructor(private readonly deps: GlassFrameDeps) {}
  isHeld() {return this.held}
  setWanted(wanted: boolean, continuous = true, requestedFps = 2) {
    this.requestedFps = wanted && continuous && Number.isFinite(requestedFps) ? Math.max(2, Math.min(30, requestedFps)) : 2
    this.wanted = wanted
    this.continuous = continuous
    if (!wanted) {this.generation++; this.captureAbort?.abort(); void this.releaseCamera()}
  }
  async close() {
    this.wanted = false; this.requestedFps = 2; this.generation++; this.captureAbort?.abort()
    const captures = [...this.inFlight]
    await this.releaseCamera()
    await Promise.all(captures)
    await this.cleanup
  }
  async capture(ready?: (frame: PerceptionFrame) => void): Promise<PerceptionFrame> {
    if (!this.wanted) throw failure("VIDEO_NOT_WANTED")
    const generation = this.generation, abort = new AbortController()
    this.captureAbort = abort
    let finished!: () => void
    const completion = new Promise<void>(resolve => {finished = resolve})
    this.inFlight.add(completion)
    const assertLive = () => {
      if (abort.signal.aborted || !this.wanted || generation !== this.generation) throw failure("OPERATION_CANCELLED")
    }
    try {
      if (this.cleanup) await this.cleanup
      assertLive()
      return await this.captureFrame(assertLive, abort.signal, ready)
    }
    finally {
      if (this.captureAbort === abort) this.captureAbort = undefined
      this.inFlight.delete(completion)
      finished()
    }
  }
  private async captureFrame(assertLive: () => void, signal: AbortSignal, ready?: (frame: PerceptionFrame) => void): Promise<PerceptionFrame> {
    const id = this.deps.id(), started = this.deps.now()
    const analyzeContinuous = this.continuous
    const phase = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const at = this.deps.now()
      try {return await work()} finally {
        this.deps.log?.("AIOS_FRAME_SOURCE_PHASE", {caller: this.deps.owner, requestId: id, phase: name, ms: this.deps.now() - at, elapsedMs: this.deps.now() - started})
      }
    }
    const caps = await phase("capabilities", () => this.deps.capabilities())
    assertLive()
    const blocked = (reason: string, detail: Record<string, unknown> = {}) => this.deps.log?.("AIOS_FRAME_SOURCE_BLOCKED", {
      caller: this.deps.owner, requestId: id, reason, connected: caps.connected, camera: caps.camera,
      simultaneousAudioVideo: caps.simultaneousAudioVideo, elapsedMs: this.deps.now() - started, ...detail,
    })
    if (!caps.connected || !caps.camera) {
      blocked(!caps.connected ? "device_disconnected" : "camera_unavailable")
      throw failure("眼镜相机未连接或未授权。")
    }
    if (!caps.simultaneousAudioVideo) {
      const conflict = this.deps.conflict()
      if (conflict) {blocked("audio_video_conflict", {conflict}); throw failure(conflict)}
    }
    const ordered = caps.simultaneousAudioVideo && this.deps.isMeta() && !!this.deps.hfp
    if (ordered) await this.orderAfterHfp(assertLive)
    assertLive()
    const now = this.deps.now()
    // A look alone takes the ordinary snapshot under this same owner. Without
    // warmup Native keeps its existing oneShot handoff and warm-idle policy;
    // removing temporary demand then cannot close an owned continuous stream
    // under the still-running HFP microphone. Guardians keep the normal lease.
    if (this.continuous && this.deps.isMeta() && (this.warmAt === undefined || now - this.warmAt > WARM_RENEW_MS)) {
      const cold = this.warmAt === undefined
      const hfp = ordered && cold ? this.deps.hfp!() : null
      this.held = true
      try {
        await phase("warmup", () => this.deps.warmup(this.deps.owner, WARM_DURATION_MS, signal, this.requestedFps))
        assertLive()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!signal.aborted) this.deps.av?.step("camera_start_failed", {error: message, ms: this.deps.now() - now,
          hfpWanted: hfp?.wanted ?? false, hfpReady: hfp?.ready ?? false})
        throw error
      }
      this.warmAt = this.deps.now()
      if (hfp) this.streamStarted(hfp, this.warmAt - now)
    }
    assertLive()
    this.held = true
    const requestedAt = this.deps.now()
    const photo = await phase("take_photo", () => this.deps.takePhoto(this.deps.owner, id, signal))
    let frame: PerceptionFrame
    try {
      assertLive()
      if (photo.size > MAX_FRAME_BYTES) throw failure("INVALID_CAPTURE")
      if (photo.deviceId && photo.deviceId !== caps.deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
      const data = await phase("read_base64", () => this.deps.readBase64(photo.photoUrl))
      assertLive()
      // Current native captures provide the frame's offset from the native call;
      // the coordinator maps it before file imports. Older native builds retain the
      // conservative request-minus-age bound. Later reading/diff never refreshes it.
      const captureLowerBoundMs = typeof photo.captureLowerBoundMs === "number" && Number.isFinite(photo.captureLowerBoundMs) && photo.captureLowerBoundMs <= this.deps.now()
        ? photo.captureLowerBoundMs
        : typeof photo.frameAgeMs === "number" && Number.isFinite(photo.frameAgeMs) && photo.frameAgeMs >= 0 ? requestedAt - photo.frameAgeMs : undefined
      const capturedAt = captureLowerBoundMs ?? this.deps.now() - (photo.frameAgeMs ?? 0)
      frame = {data, mimeType: "image/jpeg", monotonicMs: capturedAt,
        ...(captureLowerBoundMs === undefined ? {} : {captureLowerBoundMs}),
        ...(photo.deviceId === undefined ? {} : {deviceId: photo.deviceId}),
        ...(photo.width ? {width: photo.width} : {}), ...(photo.height ? {height: photo.height} : {})}
      // The same real JPEG can serve look while the source still owns this
      // capture and its file. Continuous subscribers wait for both stages.
      ready?.(frame)
      assertLive()
      // A temporary look alone keeps the existing analysis bypass.
      const frameDiff = analyzeContinuous ? await phase("frame_diff", () => this.deps.frameDiff(photo.photoUrl)) : undefined
      assertLive()
      if (analyzeContinuous && this.tap) await phase("layer2_stage", () => this.tap!(photo.photoUrl, capturedAt)).catch(error => this.deps.error(error))
      assertLive()
      if (frameDiff !== undefined) frame = {...frame, frameDiff}
    } finally {
      // The JPEG and layer-2 tap no longer need the file. Deliver now, retain
      // bounded cleanup for the next capture/close, and retry a failed deletion.
      this.cleanup = (async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {await phase("discard", () => this.deps.discard(photo.requestId, this.deps.owner)); return}
          catch (error) {this.deps.error(error)}
        }
      })()
    }
    assertLive()
    return frame
  }
  /**
   * DAT: "The HFP microphone must be fully configured before the stream starts". A stream
   * that started before HFP was wanted is stopped first (bounded by STREAM_RESTART_GAP_MS);
   * a cold start waits up to HFP_WAIT_MS for the HFP route, then starts anyway.
   */
  private async orderAfterHfp(assertLive: () => void) {
    assertLive()
    const hfp = this.deps.hfp!()
    if (!hfp.wanted) return
    const started = this.deps.now()
    if (this.warmAt !== undefined) {
      if (this.streamHfp || started - this.lastOrdered < STREAM_RESTART_GAP_MS) return
      this.deps.av?.step("stream_restart", {reason: "hfp_wanted_after_stream", hfpReady: hfp.ready})
      await this.releaseCamera()
      assertLive()
    }
    this.lastOrdered = started
    let ready = hfp.ready
    while (!ready && this.deps.now() - started < HFP_WAIT_MS) {
      await (this.deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(100)
      assertLive()
      ready = this.deps.hfp!().ready
    }
    const waitedMs = this.deps.now() - started
    if (ready) this.deps.av?.step("hfp_ready", {waitedMs})
    // HFP can be waiting for wear/connection readiness; no ordered stream has failed yet.
    else this.deps.av?.step("hfp_wait_expired", {waitedMs})
  }
  private streamStarted(before: {wanted: boolean; ready: boolean}, ms: number) {
    this.streamHfp = before.wanted && before.ready
    const after = this.deps.hfp!()
    this.deps.av?.step("stream_start", {ms, hfpWanted: before.wanted, hfpBefore: before.ready, hfpAfter: after.ready})
    if (!this.streamHfp) return
    if (after.ready) this.deps.av?.step("ordered_start_ok", {ms})
    // The stream was started after a ready HFP route. A later route loss is the
    // microphone owner's recovery; it does not undo that camera ordering or
    // authorize restarting the camera as a microphone recovery operation.
    else this.deps.av?.step("hfp_lost_after_stream", {ms})
  }
  private async releaseCamera() {
    this.warmAt = undefined
    this.streamHfp = false
    if (!this.held) return
    this.held = false
    this.deps.resetFrameDiff()
    try {await this.deps.release(this.deps.owner)} catch (error) {this.deps.error(error)}
  }
}

export type FixtureFrame = {data: string; width?: number; height?: number; frameDiff?: number}

/** Replays frames in order, wrapping around; `frameDiff` alternates unless the frame says otherwise. */
export class FixtureFrameSource implements FrameSource {
  private index = 0
  private wanted = false
  captures = 0
  constructor(private readonly frames: readonly FixtureFrame[], private readonly now: () => number) {
    if (!frames.length) throw new Error("FixtureFrameSource needs at least one frame")
  }
  setWanted(wanted: boolean) {this.wanted = wanted}
  async close() {this.wanted = false}
  async capture(): Promise<PerceptionFrame> {
    if (!this.wanted) throw failure("VIDEO_NOT_WANTED")
    const frame = this.frames[this.index % this.frames.length]
    const frameDiff = frame.frameDiff ?? (this.index % 2 ? 0.05 : 0.6)
    this.index++
    this.captures++
    return {data: frame.data, mimeType: "image/jpeg", monotonicMs: this.now(), frameDiff, ...(frame.width ? {width: frame.width} : {}), ...(frame.height ? {height: frame.height} : {})}
  }
}

/** A 1×1 JPEG, the same bytes the contract fixtures use. */
export const TINY_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP8="
