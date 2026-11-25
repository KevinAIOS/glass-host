/**
 * Reality layer 2 — on-phone frame ranker controller (contract: design/Reality映射/第二层-实现约定.md).
 *
 * Every 5 s it fetches the Hub's layer-2 config for the current perception
 * source lease; a new `version` re-computes the condition vectors natively.
 * While conditions exist it is one more perception-bus subscriber at the
 * config fps (capped by the glasses, never faster than 250 ms), so it shares
 * the single physical capture with every other consumer. The capture file is
 * decoded natively before it is discarded (`tap`), scored, run through the
 * submission state machine (layer2-policy.ts) and, when anything crosses its
 * line, posted to the Hub with the frame.
 *
 * Missing assets, a platform without the native ranker, or a Hub without the
 * endpoint turn the whole layer off quietly; nothing else depends on it.
 */
import type {PerceptionFrame, Subscriber} from "./bus"
import {
  applyVerdicts, markSubmitted, parseConfig, parseVerdicts, periodMs, reconcile, REVIEW_MS, settleFailure, step, TIERS,
  type Layer2Config, type Layer2States, type Score, type Tier,
} from "./layer2-policy"

export const LAYER2_SUBSCRIBER_ID = "aios.reality.layer2"
const ROOT = "/api/v1/phone/perception/layer2"
// Match RuntimePerception’s existing four outstanding media deliveries; never queue stale frames.
const MAX_PENDING_SUBMISSIONS = 4
const CONFIG_POLL_MS = 5000
// Isolated guardian candidate: broaden reminder candidates; cloud confirmation
// and the final consumer gate still decide whether to activate an Experience.
// 2.3: pill-bottle frames scored 2.50–2.72, so 2.5 left the first ~10 s of a visible target unsubmitted.
const REMINDER_CANDIDATE_THRESHOLD = 2.3
/** Accept a capture this much earlier than the nominal period, so bus jitter does not skip frames. */
const STAGE_SLACK_MS = 40
/** A Hub without the layer-2 endpoint (404) is asked again only this often. */
const MISSING_ENDPOINT_RETRY_MS = 60_000
let traceControllerSequence = 0

export type Layer2Status = {available: boolean; reason?: string; version?: string; tiers?: Partial<Record<string, number>>}
export interface Layer2Native {
  status(): Promise<Layer2Status>
  setConditions(conditions: Array<{key: string; phrases_en: string[]}>): Promise<unknown>
  stageFile(uri: string): Promise<number>
  score(stageId: number): Promise<Array<{key: string; raw: number; z: number}>>
}

export interface Layer2Deps {
  /** null when this platform has no native ranker. */
  native: Layer2Native | null
  request(path: string, method: "GET" | "POST", body?: unknown, signal?: AbortSignal): Promise<unknown>
  /** The current perception source lease, or null. */
  lease(): Promise<{lease_id: string} | null>
  /** Glasses connected with a usable camera; layer 2 never asks for frames otherwise. */
  cameraReady(): Promise<boolean>
  bus: {subscribe(subscriber: Subscriber): () => void; unsubscribe(id: string): void}
  /** Highest frame rate the selected glasses can deliver. */
  maxFps(): number
  now(): number
  epochNow(): number
  random(): number
  timers: {setInterval(fn: () => void, ms: number): unknown; clearInterval(id: unknown): void}
  log(event: string, detail?: Record<string, unknown>): void
  error(error: unknown): void
  /** Optional diagnostic mark only; never await or let it affect frame decisions. */
  traceFrame?(traceId: string): void
  traceFrameStage?(traceId: string, stage: "guardian_clip_started" | "guardian_clip_completed" | "guardian_frame_submitted" | "guardian_confirmation_received"): void
}

type Staged = {id: number; capturedAt: number; traceId?: string}

export class Layer2Controller {
  private started = false
  private lifecycle = 0
  private nativeJobs = new Set<Promise<unknown>>()
  private pollAbort: AbortController | null = null
  private timer?: unknown
  private polling = false
  private native: Layer2Native | null
  private tiers: Record<Tier, number> | null = null
  private leaseId: string | null = null
  private config: Layer2Config | null = null
  private states: Layer2States = {}
  private period = 250
  private subscribed = false
  private staged: Staged | null = null
  private staging = false
  private scoring = false
  private configuring = false
  private pendingSubmissions = new Set<AbortController>()
  private lastScoredAt = -Infinity
  private generation = 0
  private traceSequence = 0
  private readonly traceControllerId = ++traceControllerSequence
  private tracePrefix?: string
  private frameTraces = new WeakMap<PerceptionFrame, string>()
  private disabledReason: string | null = null
  private errors = 0
  private quietUntil = -Infinity
  readonly metrics = {scored: 0, submissions: 0, explores: 0, yes: 0, failures: 0}

  constructor(private readonly deps: Layer2Deps) {
    this.native = deps.native
  }

  start() {
    if (this.started) return
    this.started = true
    ++this.lifecycle
    this.timer = this.deps.timers.setInterval(() => void this.poll(), CONFIG_POLL_MS)
    void this.poll()
  }
  stop() {
    if (!this.started) return
    this.started = false
    ++this.lifecycle
    this.pollAbort?.abort()
    this.pollAbort = null
    this.generation++
    if (this.timer !== undefined) this.deps.timers.clearInterval(this.timer)
    this.timer = undefined
    this.deactivate()
    this.leaseId = null
    this.config = null
    this.states = {}
  }
  /** Stops admission immediately. Only native work holds model ownership;
   * network requests are aborted and late replies are lifecycle-fenced. */
  async stopAndDrain(): Promise<void> {
    this.stop()
    const lifecycle = this.lifecycle
    await Promise.allSettled([...this.nativeJobs])
    if (lifecycle === this.lifecycle) {
      this.staging = false
      this.scoring = false
      this.configuring = false
      this.staged = null
    }
  }
  private nativeCall<T>(run: () => Promise<T>): Promise<T> {
    let job: Promise<T>
    try {job = Promise.resolve(run())} catch (error) {job = Promise.reject(error)}
    this.nativeJobs.add(job)
    void job.then(() => this.nativeJobs.delete(job), () => this.nativeJobs.delete(job))
    return job
  }
  traceLoadState() {return {active: this.subscribed, conditions: Object.keys(this.states).length}}
  snapshot() {
    return {active: this.subscribed, disabled: this.disabledReason, version: this.config?.version ?? null, periodMs: this.period,
      conditions: Object.fromEntries(Object.entries(this.states).map(([k, s]) => [k, {threshold: s.threshold, blind: s.blind, awake: !!s.awake}])),
      ...this.metrics}
  }

  /** One config round. Public for tests; the interval calls it. */
  async poll(): Promise<void> {
    if (!this.started || this.polling || this.disabledReason || this.deps.now() < this.quietUntil) return
    this.polling = true
    const lifecycle = this.lifecycle
    const current = () => this.started && lifecycle === this.lifecycle
    const controller = new AbortController()
    this.pollAbort = controller
    try {
      if (!this.tiers && !await this.checkNative(current)) return
      if (!current()) return
      const lease = await this.deps.lease()
      if (!current()) return
      if (!lease) {this.forgetLease(); return}
      if (lease.lease_id !== this.leaseId) {this.forgetLease(); this.leaseId = lease.lease_id}
      const doc = await this.deps.request(`${ROOT}?lease_id=${encodeURIComponent(lease.lease_id)}`, "GET", undefined, controller.signal)
      if (!current() || this.leaseId !== lease.lease_id) return
      const config = parseConfig(doc)
      if (!config) throw new Error("LAYER2_CONFIG_INVALID")
      if (config.version !== this.config?.version) await this.apply(config)
      if (!current() || this.leaseId !== lease.lease_id) return
      const want = !!this.config?.enabled && !!this.config.conditions.length && await this.deps.cameraReady()
      if (!current()) return
      if (want) this.activate(); else this.deactivate()
      this.errors = 0
    } catch (error) {
      if (!current()) return
      const status = (error as {status?: number})?.status
      if (status === 404) {
        if (this.quietUntil === -Infinity) this.deps.log("AIOS_LAYER2_HUB_MISSING")
        this.forgetLease()
        this.quietUntil = this.deps.now() + MISSING_ENDPOINT_RETRY_MS
        return
      }
      // Signed out or the source expired: same as having no lease, nothing to log.
      if (status === 401) {this.forgetLease(); return}
      this.deactivate()
      // Keep the log quiet: the first failure and then every 12th (once a minute).
      if (this.errors++ % 12 === 0) this.deps.error(error)
    } finally {
      this.polling = false
      if (this.pollAbort === controller) this.pollAbort = null
      // A restart during an uncancellable lease lookup must not inherit its reply.
      if (this.started && lifecycle !== this.lifecycle) void this.poll()
    }
  }

  private async checkNative(current: () => boolean): Promise<boolean> {
    if (!this.native) {this.disable("native_missing"); return false}
    const status = await this.nativeCall(() => this.native!.status()).catch(error => ({available: false, reason: error instanceof Error ? error.message : String(error)}) as Layer2Status)
    if (!current()) return false
    const tiers = status.available ? status.tiers ?? {} : {}
    if (!status.available || !TIERS.every(t => typeof tiers[t] === "number" && Number.isFinite(tiers[t]))) {
      this.disable(status.reason ?? "tiers_missing")
      return false
    }
    this.tiers = {safety: tiers.safety!, reminder: Math.min(tiers.reminder!, REMINDER_CANDIDATE_THRESHOLD), chat: tiers.chat!}
    this.deps.log("AIOS_LAYER2_READY", {version: status.version, tiers: this.tiers})
    return true
  }
  private disable(reason: string) {
    this.disabledReason = reason
    this.deactivate()
    if (this.timer !== undefined) this.deps.timers.clearInterval(this.timer)
    this.timer = undefined
    this.deps.log("AIOS_LAYER2_OFF", {reason})
  }

  private async apply(config: Layer2Config) {
    const generation = ++this.generation
    this.configuring = true
    this.staged = null
    this.cancelSubmissions()
    try {
      // Replacing global condition vectors cannot overlap an older stage/score.
      await Promise.allSettled([...this.nativeJobs])
      if (generation !== this.generation || !this.started) return
      if (config.enabled && config.conditions.length)
        await this.nativeCall(() => this.native!.setConditions(config.conditions.map(c => ({key: c.key, phrases_en: c.phrases_en}))))
      if (generation !== this.generation) return
      this.config = config
      this.states = reconcile(this.states, config, this.tiers!, this.deps.now())
      // Replies from the previous configuration cannot settle this generation.
      for (const state of Object.values(this.states)) {state.inFlight = false; state.pendingRequests = 0}
      this.period = periodMs(config.fps, this.deps.maxFps())
      if (this.subscribed) this.subscribe()
      this.deps.log("AIOS_LAYER2_CONFIG", {version: config.version, conditions: config.conditions.length, periodMs: this.period})
    } finally {
      if (generation === this.generation) this.configuring = false
    }
  }
  private forgetLease() {
    this.deactivate()
    this.generation++
    this.leaseId = null
    this.config = null
    this.states = {}
  }

  private activate() {
    if (this.subscribed) return
    this.subscribed = true
    this.subscribe()
  }
  private subscribe() {
    this.deps.bus.subscribe({id: LAYER2_SUBSCRIBER_ID, video: {rule: {interval_ms: this.period - STAGE_SLACK_MS, min_period_ms: this.period}, frame: frame => this.frame(frame)}})
  }
  private cancelSubmissions() {
    for (const request of this.pendingSubmissions) request.abort()
    this.pendingSubmissions.clear()
  }
  private deactivate() {
    this.cancelSubmissions()
    if (!this.subscribed) return
    this.subscribed = false
    this.generation++
    for (const state of Object.values(this.states)) {state.inFlight = false; state.pendingRequests = 0}
    this.staged = null
    this.deps.bus.unsubscribe(LAYER2_SUBSCRIBER_ID)
  }

  /**
   * Called by the frame source with the capture file before it is discarded.
   * Decodes it natively only when layer 2 will want this frame.
   */
  async tap(url: string, capturedAt: number): Promise<void> {
    if (!this.subscribed || this.configuring || this.staging || this.scoring || capturedAt - this.lastScoredAt < this.period - STAGE_SLACK_MS) return
    this.staging = true
    const generation = this.generation
    try {
      // Mark the selected file callback before decode/staging, so that work is
      // included in the phone interval. Only its exact staged frame may submit it.
      let traceId: string | undefined
      if (this.deps.traceFrame) {
        this.tracePrefix ??= `guardian_${Math.round(this.deps.epochNow()).toString(36)}_${this.traceControllerId}`
        traceId = `${this.tracePrefix}_${++this.traceSequence}`
        try {this.deps.traceFrame(traceId)} catch { /* Diagnostic only. */ }
      }
      const id = await this.nativeCall(() => this.native!.stageFile(url))
      if (generation === this.generation && this.subscribed) this.staged = {id, capturedAt, traceId}
    } catch (error) {
      if (this.errors++ % 12 === 0) this.deps.error(error)
    } finally {this.staging = false}
  }

  /** Bus callback: accept the frame only when its capture was staged. */
  frame(frame: PerceptionFrame): boolean {
    const staged = this.staged
    if (!this.subscribed || this.configuring || this.scoring || !staged || staged.capturedAt !== frame.monotonicMs || !this.config) return false
    if (staged.traceId) this.frameTraces.set(frame, staged.traceId)
    this.staged = null
    this.scoring = true
    this.lastScoredAt = frame.monotonicMs
    void this.score(staged, frame).catch(error => {if (this.errors++ % 12 === 0) this.deps.error(error)}).finally(() => {this.scoring = false})
    return true
  }

  private deviceTiming(phase: string, frame: PerceptionFrame, detail: Record<string, unknown> = {}) {
    if (process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING !== "1") return
    this.deps.log("AIOS_GUARDIAN_DEVICE_TIMING", {phase, epoch_ms: this.deps.epochNow(),
      captured_at_ms: Math.round(this.deps.epochNow() - (this.deps.now() - frame.monotonicMs)), ...detail})
  }

  private async score(staged: Staged, frame: PerceptionFrame) {
    const generation = this.generation, config = this.config!, leaseId = this.leaseId
    this.deviceTiming("clip_start", frame, {keys: config.conditions.map(c => c.key)})
    this.traceStage(frame, "guardian_clip_started")
    const rows = await this.nativeCall(() => this.native!.score(staged.id))
    this.traceStage(frame, "guardian_clip_completed")
    this.deviceTiming("clip_end", frame, {scores: rows.map(row => ({key: row.key, z: row.z}))})
    if (generation !== this.generation || !this.subscribed || !this.started || !leaseId) return
    this.metrics.scored++
    const scores: Record<string, Score> = {}
    for (const row of rows) scores[row.key] = {raw: row.raw, z: row.z}
    const result = step(this.states, {config, scores, now: this.deps.now(), expectedFrames: REVIEW_MS / this.period, capturedAt: frame.monotonicMs, random: this.deps.random})
    this.states = result.states
    if (!result.candidates.length && !result.blindChanged) return
    // Keep scoring current frames under network backpressure, without claiming a submission.
    if (this.pendingSubmissions.size >= MAX_PENDING_SUBMISSIONS) return
    const request = new AbortController()
    this.pendingSubmissions.add(request)
    void this.submit(result, frame, generation, config, leaseId, request.signal).catch(error => {
      if (generation === this.generation && this.subscribed && this.errors++ % 12 === 0) this.deps.error(error)
    }).finally(() => {this.pendingSubmissions.delete(request)})
  }

  private async submit(result: ReturnType<typeof step>, frame: PerceptionFrame, generation: number, config: Layer2Config, leaseId: string, signal: AbortSignal) {
    const keys = result.candidates.map(c => c.key)
    this.states = markSubmitted(this.states, result.candidates, this.deps.now(), frame.monotonicMs)
    this.metrics.submissions++
    this.metrics.explores += result.candidates.filter(c => c.explore).length
    const capturedAtMs = Math.round(this.deps.epochNow() - (this.deps.now() - frame.monotonicMs))
    try {
      this.deviceTiming("submit_start", frame, {candidates: result.candidates.map(c => ({key: c.key, z: c.z}))})
      this.traceStage(frame, "guardian_frame_submitted")
      const reply = await this.deps.request(`${ROOT}/submit`, "POST", {
        lease_id: leaseId, config_version: config.version, captured_at_ms: capturedAtMs,
        image: `data:${frame.mimeType};base64,${frame.data}`, candidates: result.candidates, blind: result.blind,
        ...(this.frameTraces.has(frame) ? {trace_id: this.frameTraces.get(frame)} : {}),
      }, signal)
      this.traceStage(frame, "guardian_confirmation_received")
      if (generation !== this.generation || !this.subscribed || !this.started) return
      const verdicts = parseVerdicts(reply)
      this.deviceTiming("submit_reply", frame, {verdicts})
      this.metrics.yes += verdicts.filter(v => v.verdict === "yes").length
      this.states = applyVerdicts(this.states, keys, verdicts, this.deps.now())
    } catch (error) {
      if (generation !== this.generation || !this.subscribed || !this.started) return
      this.metrics.failures++
      this.states = settleFailure(this.states, keys)
      throw error
    }
  }
  private traceStage(frame: PerceptionFrame, stage: Parameters<NonNullable<Layer2Deps["traceFrameStage"]>>[1]) {
    const traceId = this.frameTraces.get(frame)
    if (traceId) try {this.deps.traceFrameStage?.(traceId, stage)} catch { /* Diagnostic only, never await. */ }
  }
}
