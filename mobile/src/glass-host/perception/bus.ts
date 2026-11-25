import type {AudioCaptureMetadata} from "./audio-capture-clock"
/**
 * PerceptionBus — one physical capture, many subscribers.
 *
 * The bus owns the camera schedule and the microphone lease. Subscribers bring
 * a `SamplingRule`; on every tick the bus works out who is due, captures ONE
 * frame, and hands that same frame to every subscriber whose rule it satisfies.
 * PCM arrives once and is fanned out to every distinct audio sink.
 *
 * What the bus deliberately does not do: queueing. A subscriber's `frame()`
 * returns whether it accepted the frame, so each subscriber keeps its own
 * bounded queue with its own drop policy (the Runtime keeps four in flight; a
 * miniapp keeps the newest `keep_latest`).
 */
import {
  DEFAULT_MIN_PERIOD_MS,
  dueAtFrame,
  period,
  wantsFrame,
  withBoost,
  boosted,
  type SamplingRule,
  type SpeechState,
  type SubscriberClock,
} from "./sampling"

export type PerceptionFrame = {
  data: string
  mimeType: "image/jpeg" | "image/png"
  /** Capture time on the phone's monotonic clock. */
  monotonicMs: number
  /** Internal photo provenance; absent when the source cannot prove the capture's time or identity. */
  captureLowerBoundMs?: number
  deviceId?: string
  frameDiff?: number
  width?: number
  height?: number
}

export interface AudioSink {
  /** 16 kHz mono signed 16-bit PCM. `endMs` is the capture end on the monotonic clock. */
  pcm(bytes: Uint8Array, startMs: number, endMs: number, capture?: AudioCaptureMetadata): void
  /** The bus paused capture; anything buffered is now a real gap. */
  paused?(): void
}

export interface VideoSubscription {
  rule: SamplingRule
  /** A bounded look reuses the one-shot snapshot's warm-idle handoff; other subscriptions hold video continuously. */
  temporary?: boolean
  /** Opt-in: a source notification triggers capture; timer remains a startup/fallback path. */
  sourceDriven?: boolean
  /** Return true when the frame was taken; false leaves the subscriber's clock untouched so it is retried. */
  frame(frame: PerceptionFrame): boolean
}

export interface Subscriber {
  id: string
  video?: VideoSubscription
  audio?: AudioSink
}

export interface BusPorts {
  now(): number
  capture(ready?: (frame: PerceptionFrame) => void): Promise<PerceptionFrame>
  microphone(enabled: boolean): void
  /** Optional: told when the first video subscriber arrives and when the last one leaves, so a source can hold the camera open. */
  videoWanted?(wanted: boolean, continuous: boolean, requestedFps?: number): void
  error(error: unknown): void
  /** Optional: lets the bus schedule its own ticks. Tests call tick() directly instead. */
  timer?: {setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void}
  /** Shortest interval any subscriber can be scheduled at. Defaults to 250 ms (the legacy Runtime cadence). */
  floorMs?: number
}

export type BusMetrics = {captures: number; errors: number; subscribers: number; video: number; audioSinks: number; paused: boolean}

type Entry = {subscriber: Subscriber; clock: SubscriberClock; sourceRetryAfter?: number; boost?: {intervalMs: number; until: number}}
type Capture = {generation: number; readyGeneration: number; ready: Promise<PerceptionFrame>; full: Promise<PerceptionFrame>; rejectReady(error: unknown): void}

const MAX_TICK_GAP_MS = 250
/** After a failed capture, everyone who was due waits at least this long before trying again. */
const CAPTURE_ERROR_BACKOFF_MS = 1000

export class PerceptionBus {
  private entries = new Map<string, Entry>()
  private speechState: SpeechState = {speaking: false, lastSpeech: -Infinity}
  private paused = false
  private busy = false
  private capturing?: Capture
  private latest?: PerceptionFrame
  private latestReady?: PerceptionFrame
  private sourceSignalAt = -Infinity
  private sourceSignalKey = ""
  private sourcePending = false
  private generation = 0
  private readyGeneration = 0
  private readyAbort = new AbortController()
  private armed?: unknown
  private metrics = {captures: 0, errors: 0}
  private videoWanted = false
  private continuousVideoWanted = false
  private requestedFps = 2
  private readonly floorMs: number
  constructor(private readonly ports: BusPorts) {
    this.floorMs = ports.floorMs ?? DEFAULT_MIN_PERIOD_MS
  }

  snapshot(): BusMetrics {
    return {
      ...this.metrics,
      subscribers: this.entries.size,
      video: [...this.entries.values()].filter(e => e.subscriber.video).length,
      audioSinks: this.audioSinks().length,
      paused: this.paused,
    }
  }
  has(id: string) {return this.entries.has(id)}
  ids() {return [...this.entries.keys()]}
  wantsAudio() {return this.audioSinks().length > 0}
  wantsVideo() {return [...this.entries.values()].some(e => e.subscriber.video)}
  speech(): SpeechState {return {...this.speechState}}

  /** Register (or replace) a subscriber. Returns its unsubscribe function. */
  subscribe(subscriber: Subscriber): () => void {
    const now = this.ports.now()
    const previous = this.entries.get(subscriber.id)
    // Re-subscribing keeps the same entry: a tick whose capture is in flight still delivers to it.
    // (RuntimePerception re-subscribes on every Workbench update; a fresh entry here silently
    // dropped every frame whose capture overlapped one.)
    if (previous) previous.subscriber = subscriber
    else this.entries.set(subscriber.id, {subscriber, clock: {lastVisual: -Infinity, nextVisual: now}})
    this.syncMicrophone()
    this.syncVideo()
    this.arm()
    return () => {if (this.entries.get(subscriber.id)?.subscriber === subscriber) this.unsubscribe(subscriber.id)}
  }
  unsubscribe(id: string) {
    if (!this.entries.delete(id)) return
    this.syncMicrophone()
    this.syncVideo()
    this.arm()
  }
  /** Change a subscriber's video rule without losing its clock. */
  setRule(id: string, rule: SamplingRule) {
    const entry = this.entries.get(id)
    if (!entry?.subscriber.video) return
    entry.subscriber = {...entry.subscriber, video: {...entry.subscriber.video, rule}}
    this.arm()
  }
  /** "Look closer": sample this subscriber at `intervalMs` until the deadline, then fall back to its rule. */
  boost(id: string, options: {intervalMs: number; durationMs: number}) {
    const entry = this.entries.get(id)
    if (!entry?.subscriber.video) return false
    const now = this.ports.now()
    entry.boost = {intervalMs: Math.max(this.floorMs, options.intervalMs), until: now + options.durationMs}
    entry.clock.nextVisual = Math.min(entry.clock.nextVisual, now)
    this.arm()
    return true
  }
  clearBoost(id: string) {const entry = this.entries.get(id); if (entry) entry.boost = undefined; this.arm()}

  speak(active: boolean, at = this.ports.now()) {
    if (active || this.speechState.speaking) this.speechState.lastSpeech = at
    this.speechState.speaking = active
    // A speech onset may make a previously distant visual deadline due now.
    if (active)
      for (const entry of this.entries.values())
        if (entry.subscriber.video && boosted(this.effectiveRule(entry, at), this.speechState, at))
          entry.clock.nextVisual = Math.min(entry.clock.nextVisual, at)
    if (active) this.arm()
  }

  pause() {
    this.paused = true
    this.invalidateFrames()
    this.ports.microphone(false)
    for (const sink of this.audioSinks()) sink.paused?.()
    this.disarm()
  }
  resume() {
    this.paused = false
    this.syncMicrophone()
    this.arm()
  }
  close() {
    this.entries.clear()
    this.invalidateFrames()
    this.speechState = {speaking: false, lastSpeech: -Infinity}
    this.paused = false
    this.disarm()
    this.ports.microphone(false)
    this.syncVideo()
  }

  audioDiscontinuity() {for (const sink of this.audioSinks()) sink.paused?.()}

  /** One PCM packet in, one delivery per distinct audio sink. */
  pcm(bytes: Uint8Array, capturedEndMs = this.ports.now(), capture?: AudioCaptureMetadata) {
    if (this.paused) return
    const sinks = this.audioSinks()
    if (!sinks.length) return
    const startMs = capturedEndMs - bytes.length / 32
    for (const sink of sinks) {
      try {sink.pcm(bytes, startMs, capturedEndMs, capture)} catch (error) {this.metrics.errors++; this.ports.error(error)}
    }
  }

  /** Latest proven frame or an immediate capture through the same source; no sampling-timer wait. */
  async requestFrame({maxAgeMs = 1000, stage = "full", signal}: {maxAgeMs?: number; stage?: "ready" | "full"; signal?: AbortSignal} = {}): Promise<PerceptionFrame> {
    const generation = this.generation
    const readyGeneration = this.readyGeneration
    const signals = [signal, stage === "ready" ? this.readyAbort.signal : undefined].filter((value): value is AbortSignal => !!value)
    const assertCurrent = () => {
      if (signals.some(value => value.aborted)) throw new Error("OPERATION_CANCELLED")
      if (this.paused || !this.wantsVideo() || generation !== this.generation) throw new Error("VIDEO_NOT_WANTED")
    }
    assertCurrent()
    const wait = <T>(pending: Promise<T>): Promise<T> => !signals.length ? pending : new Promise<T>((resolve, reject) => {
      const cleanup = () => {for (const value of signals) value.removeEventListener("abort", onAbort)}
      const onAbort = () => {cleanup(); reject(new Error("OPERATION_CANCELLED"))}
      for (const value of signals) value.addEventListener("abort", onAbort, {once: true})
      if (signals.some(value => value.aborted)) {onAbort(); return}
      pending.then(frame => {cleanup(); resolve(frame)}, error => {cleanup(); reject(error)})
    })
    const usable = (frame: PerceptionFrame | undefined) => {
      const capturedAt = frame?.captureLowerBoundMs ?? frame?.monotonicMs
      return frame !== undefined && typeof capturedAt === "number" && Number.isFinite(capturedAt) &&
        this.ports.now() - capturedAt >= 0 && this.ports.now() - capturedAt <= maxAgeMs
    }
    const latest = stage === "ready" ? this.latestReady : this.latest
    if (usable(latest)) return latest!
    // A scheduled capture already owns the source. Reuse its result if still fresh;
    // otherwise issue one immediate next capture, never a second concurrent owner.
    if (this.capturing) {
      const capture = this.capturing
      if (capture.generation !== generation || (stage === "ready" && capture.readyGeneration !== readyGeneration)) {
        // Its ready promise may already have resolved before pause/close.
        // Only wait for that old capture to release the source; never reuse it.
        await wait(capture.full.catch(() => undefined)); assertCurrent()
      } else {
        const pending = await wait(capture[stage])
        assertCurrent()
        if (usable(pending)) return pending
        // An already-read JPEG can age out while diff/stage still owns its file.
        // Wait for that full capture before starting the next; cancellation only
        // removes this waiter, never the guardian's in-flight work.
        if (stage === "ready") {await wait(capture.full); assertCurrent()}
      }
    }
    const frame = await wait(this.captureNow()[stage])
    assertCurrent()
    if (!usable(frame)) throw new Error("LOOK_STALE_FRAME")
    return frame
  }

  /** Metadata only: JPEG and provenance still come through the single shared capture. */
  frameAvailable(key: string) {
    if (this.paused || !key || key === this.sourceSignalKey || ![...this.entries.values()].some(e => e.subscriber.video?.sourceDriven)) return
    this.sourceSignalKey = key
    this.sourceSignalAt = this.ports.now()
    if (this.busy) {this.sourcePending = true; return}
    void this.tick(true)
  }
  resetFrameNotifications() {this.sourceSignalAt = -Infinity; this.sourceSignalKey = ""; this.sourcePending = false; this.arm()}
  private due(entry: Entry, at: number, sourceTick: boolean) {
    const video = entry.subscriber.video
    if (!video || at < (entry.sourceRetryAfter ?? -Infinity)) return false
    if (video.sourceDriven && at - this.sourceSignalAt < 2000) {
      return sourceTick && at >= entry.clock.lastVisual + period(this.effectiveRule(entry, at), this.speechState, at, this.floorMs)
    }
    return wantsFrame(this.effectiveRule(entry, at), entry.clock, this.speechState, at)
  }

  /** Capture at most once and fan the frame out to every subscriber that is due. */
  async tick(sourceTick = false): Promise<void> {
    if (this.paused || this.busy) return
    const now = this.ports.now()
    if (![...this.entries.values()].some(entry => this.due(entry, now, sourceTick))) {this.arm(); return}
    try {await this.captureNow(sourceTick).full} catch { /* captureNow reports the source failure once. */ }
  }

  private captureNow(sourceTick = false): Capture {
    if (this.capturing) return this.capturing
    const now = this.ports.now()
    const generation = this.generation
    const readyGeneration = this.readyGeneration
    const current = () => generation === this.generation && !this.paused && this.wantsVideo()
    const readyCurrent = () => current() && readyGeneration === this.readyGeneration
    const due = [...this.entries.values()].filter(entry => this.due(entry, now, sourceTick))
    this.busy = true
    this.disarm()
    for (const entry of due) entry.clock.nextVisual = now + period(this.effectiveRule(entry, now), this.speechState, now, this.floorMs)
    let resolveReady!: (frame: PerceptionFrame) => void, rejectReady!: (error: unknown) => void
    const ready = new Promise<PerceptionFrame>((resolve, reject) => {resolveReady = resolve; rejectReady = reject})
    let raw: PerceptionFrame | undefined
    const publishReady = (frame: PerceptionFrame) => {
      if (raw) return
      if (!readyCurrent()) {rejectReady(new Error("OPERATION_CANCELLED")); return}
      raw = frame
      this.latestReady = frame
      resolveReady(frame)
    }
    const task = Promise.resolve().then(() => this.ports.capture(publishReady)).then(frame => {
      this.metrics.captures++
      publishReady(frame) // Sources without an early callback retain their full-frame behavior.
      if (current()) this.latest = frame
      if (readyCurrent()) this.latestReady = frame
      for (const entry of due) {
        if (!current() || this.entries.get(entry.subscriber.id) !== entry) continue
        const video = entry.subscriber.video
        if (!video) continue
        const rule = this.effectiveRule(entry, frame.monotonicMs)
        const dueAtCapture = dueAtFrame(rule, entry.clock, this.speechState, frame)
        let accepted = false
        if (dueAtCapture) {
          try {accepted = video.frame(frame)} catch (error) {this.metrics.errors++; this.ports.error(error)}
          if (accepted) entry.clock.lastVisual = frame.monotonicMs
        }
        // A change check must not move the fixed interval deadline back by a
        // whole change period when the captured frame is just before it.
        // Keep the real frame timestamp, the subscriber's minimum period and
        // the error branch's independent retry backoff intact. A rejected or
        // throwing subscriber retains its normal period for backpressure.
        if ((!dueAtCapture || accepted) && rule.interval_ms !== undefined && Number.isFinite(entry.clock.lastVisual)) {
          const deadline = entry.clock.lastVisual + rule.interval_ms
          const earliest = now + (rule.min_period_ms ?? this.floorMs)
          entry.clock.nextVisual = Math.min(entry.clock.nextVisual, Math.max(earliest, deadline))
        }
      }
      return frame
    }).catch(error => {
      rejectReady(error)
      if (this.latestReady === raw) this.latestReady = undefined
      this.metrics.errors++
      this.ports.error(error)
      for (const entry of due) {entry.clock.nextVisual = Math.max(entry.clock.nextVisual, now + CAPTURE_ERROR_BACKOFF_MS); entry.sourceRetryAfter = now + CAPTURE_ERROR_BACKOFF_MS}
      throw error
    }).finally(() => {if (this.capturing === capture) this.capturing = undefined; this.busy = false; this.arm()
      if (this.sourcePending) {this.sourcePending = false; void this.tick(true)}
    })
    const capture = {generation, readyGeneration, ready, full: task, rejectReady}
    // Ticks await full; looks may await only ready. Both failures are still
    // reported once above, without leaving the unused phase unhandled.
    void ready.catch(() => {})
    void task.catch(() => {})
    this.capturing = capture
    return capture
  }

  /** Milliseconds until the next tick is worth running, or null when nobody wants video. */
  nextTickInMs(now = this.ports.now()): number | null {
    let next = Infinity
    for (const entry of this.entries.values()) if (entry.subscriber.video) next = Math.min(next, entry.subscriber.video.sourceDriven && now - this.sourceSignalAt < 2000 ? this.sourceSignalAt + 2000 : entry.clock.nextVisual)
    if (next === Infinity) return null
    return Math.min(MAX_TICK_GAP_MS, Math.max(this.floorMs, next - now))
  }

  private effectiveRule(entry: Entry, at: number): SamplingRule {
    if (entry.boost && at >= entry.boost.until) entry.boost = undefined
    return withBoost(entry.subscriber.video!.rule, entry.boost, at)
  }
  private audioSinks(): AudioSink[] {
    const sinks = new Set<AudioSink>()
    for (const entry of this.entries.values()) if (entry.subscriber.audio) sinks.add(entry.subscriber.audio)
    return [...sinks]
  }
  private syncMicrophone() {this.ports.microphone(!this.paused && this.wantsAudio())}
  private syncVideo() {
    const wanted = this.wantsVideo()
    const continuous = [...this.entries.values()].some(entry => entry.subscriber.video && !entry.subscriber.video.temporary)
    const now = this.ports.now()
    const requestedFps = Math.max(2, ...[...this.entries.values()].filter(entry => entry.subscriber.video && !entry.subscriber.video.temporary)
      .map(entry => Math.ceil(1000 / period(this.effectiveRule(entry, now), this.speechState, now, this.floorMs))))
    if (wanted === this.videoWanted && continuous === this.continuousVideoWanted && requestedFps === this.requestedFps) return
    this.requestedFps = requestedFps
    this.videoWanted = wanted
    this.continuousVideoWanted = continuous
    if (!wanted) this.invalidateFrames()
    this.ports.videoWanted?.(wanted, continuous, requestedFps)
  }
  private invalidateFrames() {
    this.sourceSignalAt = -Infinity; this.sourceSignalKey = ""; this.sourcePending = false
    this.generation++
    this.latest = undefined
    this.invalidateReadyFrames()
  }
  /** Account/connection boundary for looks; full capture, guardian fan-out and camera demand continue unchanged. */
  invalidateReadyFrames() {
    this.readyGeneration++
    this.latestReady = undefined
    this.readyAbort.abort()
    this.readyAbort = new AbortController()
    this.capturing?.rejectReady(new Error("OPERATION_CANCELLED"))
  }
  private disarm() {if (this.armed !== undefined && this.ports.timer) {this.ports.timer.clearTimeout(this.armed); this.armed = undefined}}
  private arm() {
    this.syncVideo()
    const timer = this.ports.timer
    if (!timer) return
    this.disarm()
    if (this.paused || this.busy) return
    const delay = this.nextTickInMs()
    if (delay === null) return
    this.armed = timer.setTimeout(() => {this.armed = undefined; void this.tick()}, delay)
  }
}
