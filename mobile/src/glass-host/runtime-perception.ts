import {Buffer} from "buffer"
import type {ActivityAccepted, ActivityView, AudioPut, VisualPut} from "../../../aios/packages/runtime-client/src/index"
import {PerceptionBus, type AudioSink, type PerceptionFrame as BusFrame} from "./perception/bus"
import {ruleFromObservationPolicy} from "./perception/sampling"
import {forgetLatestFrame, setLatestFrame} from "./activity-frames"

type MediaStream = {
  readonly isClosed?: boolean
  reattachActivity(value: {activity_id: string; source_id: string; generation: number; monotonic_origin_ms: number; media_origin_ms: number}): Promise<ActivityAccepted>
  putAudio(value: AudioPut): Promise<unknown>
  putVisual(value: VisualPut): Promise<unknown>
}
type Consumer = {activity: ActivityView; sourceId: string; generation: number; origin: number; audioSequence: number; visualSequence: number; audioEnd: number; pending: number; stream: MediaStream; epoch: number; camera: boolean}
/** What the Hub's Reality runtime allows for one Activity (POST /api/v1/phone/perception/camera): its video track only with `camera`. */
export type CameraGrant = {camera: boolean}
export type PerceptionFrame = BusFrame
export type PerceptionMetrics = {audioPackets: number; visualFrames: number; dropped: number; errors: number; consumers: number}

/** Runtime Activities as perception-bus subscribers: independent identities, clocks and bounded delivery, one physical capture. */
export class RuntimePerception {
  readonly bus: PerceptionBus
  private readonly ownsBus: boolean
  private consumers = new Map<string, Consumer>()
  private attaching = new Map<string, Promise<void>>()
  private pendingActivities = new Map<string, ActivityView>()
  private cameraGrants = new Map<string, boolean>()
  private attachmentVersions = new Map<string, number>()
  private retired = new Set<string>()
  private controllerActivities = new Map<string, Map<string, "confirmed" | "terminal">>()
  private epoch = 0
  private audio = Buffer.alloc(0)
  private audioEnd = 0
  private metrics: PerceptionMetrics = {audioPackets: 0, visualFrames: 0, dropped: 0, errors: 0, consumers: 0}
  /** One sink shared by every Activity: PCM is batched once and fanned out with each Activity's own clock. */
  private readonly audioSink: AudioSink = {
    pcm: (bytes, _start, end) => this.batchPcm(bytes, end),
    paused: () => {this.audio = Buffer.alloc(0)},
  }
  constructor(private readonly ports: {
    now(): number
    stream(session: string): Promise<MediaStream>
    error(error: unknown): void
    /** Share a Host-wide bus; otherwise the Runtime owns a private one built from the ports below. */
    bus?: PerceptionBus
    microphone?(enabled: boolean): void
    capture?(): Promise<PerceptionFrame>
  }) {
    this.ownsBus = !ports.bus
    this.bus = ports.bus ?? new PerceptionBus({
      now: ports.now,
      capture: () => {if (!ports.capture) throw new Error("RUNTIME_PERCEPTION_NO_CAPTURE"); return ports.capture()},
      microphone: enabled => ports.microphone?.(enabled),
      error: error => ports.error(error),
    })
  }
  private static id(activityId: string) {return `runtime:${activityId}`}
  snapshot() {return {...this.metrics, consumers: this.consumers.size}}
  has(activityId: string) {
    const consumer = this.consumers.get(activityId)
    return this.attaching.has(activityId) || (!!consumer && !(consumer.activity.experience_mode === "guardian" && consumer.stream.isClosed))
  }
  hasVisualSource(activityId: string, sourceId: string) {
    const consumer = this.consumers.get(activityId)
    return !!consumer && consumer.sourceId === sourceId && consumer.camera && consumer.activity.policy.visual?.source_enabled === true
  }
  wantsAudio() {return [...this.consumers.values()].some(c => c.activity.policy.audio?.source_enabled === true)}
  async attach(accepted: ActivityAccepted, grant: CameraGrant = {camera: true}) {
    if (!accepted.activity || !["active", "starting"].includes(accepted.activity.status)) return
    const camera = grant.camera === true
    const id = accepted.activity.activity_id
    if (this.retired.has(id) || this.controllerActivities.get(accepted.activity.session_id)?.get(id) === "terminal") return
    if (!accepted.source || accepted.source.source_id !== accepted.activity.source_id ||
      !Number.isSafeInteger(accepted.source.generation) || accepted.source.generation < 1)
      throw new Error("RUNTIME_MEDIA_SOURCE_IDENTITY_MISMATCH")
    const old = this.consumers.get(id)
    const known = old?.activity ?? this.pendingActivities.get(id)
    if (known && (known.session_id !== accepted.activity.session_id || known.source_id !== accepted.source.source_id))
      throw new Error("RUNTIME_MEDIA_SOURCE_IDENTITY_MISMATCH")
    this.cameraGrants.set(id, camera)
    // A delayed start/recovery snapshot must not retire a newer, healthy capture.
    // A failed guardian carrier can be replaced while the Hub source generation
    // stays the same. Rebind through the existing grant watcher/heartbeat; never
    // revive a stale generation or change ordinary Experience attachment rules.
    const recoverClosedGuardian = old?.activity.experience_mode === "guardian" && old.stream.isClosed === true &&
      accepted.source.generation === old.generation
    if (old && accepted.source.generation <= old.generation && !recoverClosedGuardian) {
      if (accepted.source.generation === old.generation) old.activity = accepted.activity
      old.camera = camera; this.subscribe(old)
      return
    }
    const existing = this.attaching.get(id)
    if (existing) {this.pendingActivities.set(id, accepted.activity); return existing}
    const epoch = this.epoch
    const version = this.attachmentVersions.get(id) ?? 0
    const current = () => epoch === this.epoch && !this.retired.has(id) && this.attachmentVersions.get(id) === version
    this.attachmentVersions.set(id, version)
    this.pendingActivities.set(id, accepted.activity)
    this.drop(id) // An older source cannot deliver while its replacement is being attached.
    const task = (async () => {
      const stream = await this.ports.stream(accepted.activity.session_id)
      if (!current()) return
      const origin = this.ports.now()
      const reply = await stream.reattachActivity({activity_id: id, source_id: accepted.source.source_id,
        generation: accepted.source.generation, monotonic_origin_ms: origin, media_origin_ms: 0})
      if (!current()) return
      if (reply.activity.activity_id !== id || reply.activity.session_id !== accepted.activity.session_id ||
        reply.source.source_id !== accepted.source.source_id || !Number.isSafeInteger(reply.source.generation) || reply.source.generation < accepted.source.generation)
        throw new Error("RUNTIME_MEDIA_SOURCE_IDENTITY_MISMATCH")
      const effectiveCamera = this.cameraGrants.get(id) === true
      const consumer: Consumer = {activity: {...reply.activity, policy: this.pendingActivities.get(id)?.policy ?? reply.activity.policy}, sourceId: reply.source.source_id,
        generation: reply.source.generation, origin, audioSequence: 0, visualSequence: 0, audioEnd: 0, pending: 0, stream, epoch, camera: effectiveCamera}
      this.consumers.set(id, consumer)
      this.subscribe(consumer)
      console.info("AIOS_PERCEPTION_ATTACH", JSON.stringify({activity: id, audio: consumer.activity.policy.audio?.source_enabled === true, video: consumer.activity.policy.visual?.source_enabled === true && effectiveCamera}))
    })()
    this.attaching.set(id, task)
    try {await task} finally {if (this.attaching.get(id) === task) {this.attaching.delete(id); this.pendingActivities.delete(id)}}
  }
  /** Revoke this attachment, including a late pending acceptance. A later fresh grant may attach again. */
  detach(id: string) {
    this.attachmentVersions.set(id, (this.attachmentVersions.get(id) ?? 0) + 1)
    this.attaching.delete(id); this.pendingActivities.delete(id); this.cameraGrants.delete(id)
    this.drop(id)
  }
  reconcile(activities: Record<string, ActivityView | null>) {
    // Controller confirmation can precede the camera-grant watcher and attach().
    // Keep history per session; a terminal ID never becomes active again in this Host epoch.
    for (const [session, current] of Object.entries(activities)) {
      if (current && current.session_id !== session) continue
      let known = this.controllerActivities.get(session)
      if (!known && current) {known = new Map(); this.controllerActivities.set(session, known)}
      if (!known) continue
      for (const [id, state] of known) {
        if (state === "confirmed" && current?.activity_id !== id) known.set(id, "terminal")
      }
      if (current && known.get(current.activity_id) !== "terminal") {
        known.set(current.activity_id, ["active", "starting"].includes(current.status) ? "confirmed" : "terminal")
      }
    }
    for (const [id, activity] of [...this.consumers].map(([id, c]) => [id, c.activity] as const).concat([...this.pendingActivities])) {
      if (!Object.prototype.hasOwnProperty.call(activities, activity.session_id)) continue
      const current = activities[activity.session_id]
      if (current && current.session_id !== activity.session_id) continue
      const state = this.controllerActivities.get(activity.session_id)?.get(id)
      // Hub authorization can arrive while Controller still shows null or the previous Activity.
      if (!state && (!current || current.activity_id !== id)) continue
      if (state === "terminal" || !current || current.activity_id !== id || !["active", "starting"].includes(current.status)) {
        this.retired.add(id); this.detach(id)
      } else {
        const consumer = this.consumers.get(id)
        if (consumer) {consumer.activity = current; this.subscribe(consumer)}
      }
    }
  }
  /** (Re)register one Activity with the bus; the bus keeps its clock across policy updates. */
  private subscribe(c: Consumer) {
    const policy = c.activity.policy
    this.bus.subscribe({
      id: RuntimePerception.id(c.activity.activity_id),
      // The glasses camera only for an Activity the Hub granted it (reality/camera.py); otherwise microphone only.
      video: policy.visual?.source_enabled && c.camera ? {rule: ruleFromObservationPolicy(policy), frame: frame => this.frame(c, frame)} : undefined,
      audio: policy.audio?.source_enabled ? this.audioSink : undefined,
    })
  }
  private drop(id: string) {
    this.consumers.delete(id)
    forgetLatestFrame(id)
    this.bus.unsubscribe(RuntimePerception.id(id))
  }
  speech(active: boolean, at = this.ports.now()) {this.bus.speak(active, at)}
  pause() {this.bus.pause()}
  resume() {this.bus.resume()}
  close() {
    this.epoch++
    for (const id of [...this.consumers.keys()]) this.bus.unsubscribe(RuntimePerception.id(id))
    this.consumers.clear(); this.attaching.clear(); this.pendingActivities.clear(); this.retired.clear(); this.controllerActivities.clear(); this.cameraGrants.clear(); this.attachmentVersions.clear()
    this.audio = Buffer.alloc(0)
    if (this.ownsBus) this.bus.close()
  }
  /** Feed PCM through the bus (the Host feeds a shared bus directly; a private bus is fed here). */
  pcm(bytes: Uint8Array, capturedEndMs = this.ports.now()) {this.bus.pcm(bytes, capturedEndMs)}
  tick() {return this.bus.tick()}
  private pcmSeen = 0
  private batchPcm(bytes: Uint8Array, capturedEndMs: number) {
    if (++this.pcmSeen % 250 === 1) console.info("AIOS_PERCEPTION_AUDIO", JSON.stringify({...this.metrics, seen: this.pcmSeen, attached: this.consumers.size}))
    if (bytes.length % 2 || bytes.length > 64_000) return
    // A real capture gap remains a gap, rather than becoming fabricated contiguous speech.
    const duration = bytes.length / 32
    if (this.audio.length && Math.abs(capturedEndMs - duration - this.audioEnd) > 150) this.audio = Buffer.alloc(0)
    this.audio = Buffer.concat([this.audio, bytes])
    this.audioEnd = capturedEndMs
    if (this.audio.length < 6400) return // 200 ms at 16 kHz, one network command per batch.
    const pcm16 = this.audio.toString("base64")
    const end = this.audioEnd
    const start = end - this.audio.length / 32
    this.audio = Buffer.alloc(0)
    for (const c of this.consumers.values()) {
      if (!c.activity.policy.audio?.source_enabled || start < c.origin) continue
      const mediaStart = Math.max(c.audioEnd, start - c.origin)
      const mediaEnd = mediaStart + (end - start)
      c.audioEnd = mediaEnd
      this.deliver(c, () => c.stream.putAudio({activity_id: c.activity.activity_id, source_id: c.sourceId,
        generation: c.generation, sequence: ++c.audioSequence, pcm16, sample_rate: 16000, channels: 1,
        media_time_start_ms: mediaStart, media_time_end_ms: mediaEnd,
        capture_monotonic_ms: c.origin + mediaEnd}), "audioPackets")
    }
  }
  /** Bus callback: the frame is accepted when this Activity has room in flight. */
  private frame(c: Consumer, frame: BusFrame): boolean {
    if (this.consumers.get(c.activity.activity_id) !== c || frame.monotonicMs < c.origin) return false
    const accepted = c.pending < 4
    if (accepted) setLatestFrame(c.activity.activity_id, `data:${frame.mimeType};base64,${frame.data}`)
    this.deliver(c, () => c.stream.putVisual({activity_id: c.activity.activity_id, source_id: c.sourceId,
      generation: c.generation, sequence: ++c.visualSequence, image: `data:${frame.mimeType};base64,${frame.data}`,
      media_type: frame.mimeType, media_time_ms: Math.max(0, frame.monotonicMs - c.origin),
      capture_monotonic_ms: frame.monotonicMs, ...(frame.frameDiff === undefined ? {} : {frame_diff: frame.frameDiff})}), "visualFrames")
    return accepted
  }
  private deliver(c: Consumer, send: () => Promise<unknown>, metric: "audioPackets" | "visualFrames") {
    if (c.pending >= 4) {this.metrics.dropped++; return}
    c.pending++
    void Promise.resolve().then(() => {if (this.consumers.get(c.activity.activity_id) !== c) return; return send()}).then(() => {if (this.consumers.get(c.activity.activity_id) === c) this.metrics[metric]++}).catch(error => {
      if (this.consumers.get(c.activity.activity_id) !== c) return
      this.metrics.errors++
      console.warn("AIOS_PERCEPTION_SEND_FAILED", metric, error instanceof Error ? error.message : String(error))
      this.drop(c.activity.activity_id)
      this.ports.error(error)
    }).finally(() => {c.pending--})
  }
}
