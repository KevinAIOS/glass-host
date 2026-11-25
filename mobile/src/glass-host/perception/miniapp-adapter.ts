/**
 * Host side of `session.perception` for local miniapps.
 *
 * Every `aios_perception_*` request from the engine lands here. The adapter
 * validates against the contract, applies the miniapp's granted permissions and
 * the power budget, registers bus subscribers for streams, forwards
 * subscriptions to the backend port, and pushes chunks / events / state changes
 * back through `forward` (the engine's per-miniapp event fan-out).
 *
 * Frames and audio never bypass the bus: a stream is just one more subscriber
 * with its own sampling rule and its own bounded queue.
 */
import {Buffer} from "buffer"
import type {AudioSink, PerceptionBus, PerceptionFrame} from "./bus"
import {clampVideo, missingContractPermissions, powerState, type DeviceLimits} from "./budget"
import {ContractFailure, contractError, SCHEMA_VERSION, type AudioChunkMs, type SignalReading, type StreamChunk, type StreamOpened, type SubscriptionStatus} from "./contracts"
import {ruleFromFps} from "./sampling"
import type {SubscriptionBackend} from "./signals/backend"
import {signalById} from "./signals/catalog"
import type {SignalHub} from "./signals/hub"
import {validateIdRequest, validatePauseRequest, validateStreamRequest, validateSubscription} from "./validate"

export const PERCEPTION_REQUEST = {
  PROGRAM_REPORT: "aios_perception_program_report",
  STREAM_START: "aios_perception_stream_start",
  STREAM_STOP: "aios_perception_stream_stop",
  SUBSCRIBE: "aios_perception_subscribe",
  PAUSE: "aios_perception_pause",
  RESUME: "aios_perception_resume",
  UNSUBSCRIBE: "aios_perception_unsubscribe",
  LIST: "aios_perception_list",
  READ_SIGNAL: "aios_perception_read_signal",
} as const
export const PERCEPTION_STREAM = {CHUNK: "aios_perception_chunk", EVENT: "aios_perception_event", STATE: "aios_perception_state"} as const

export interface AdapterDeps {
  log?(event: string, detail: Record<string, unknown>): void
  /** Synchronous bounded diagnostics only; no media or authorization values. */
  trace?(event: {stage: string; stream_id: string; cause?: string; frames?: number; with_reference?: number; without_reference?: number}): void
  programs?: {references(frame: PerceptionFrame, owner: string, stream: string): Array<{ref: string; program_id: string; retention_ms?: number; expires_at_ms?: number}>; revoke(stream: string): void; report(owner: string, stream: string, report: Record<string, unknown>, current: () => Promise<void>): Promise<unknown>}
  bus: PerceptionBus
  hub: SignalHub
  backend: SubscriptionBackend
  /** Monotonic clock shared with the bus. */
  now(): number
  /** Wall clock, for `captured_at` (epoch ms). */
  epochNow(): number
  id(): string
  /** Manifest permissions the user granted this miniapp (CAMERA, MICROPHONE, LOCATION, CALENDAR, …). */
  granted(packageName: string): Promise<readonly string[]>
  /** Atomic backend authorization + usage recording for a verified code Experience.
   * undefined means the Host verified this is an ordinary App; only then use manifest grants.
   */
  sensorUse?(packageName: string, permission: string, useId: string): Promise<boolean | undefined>
  /** The engine's per-miniapp event delivery. */
  forward(packageName: string, streamType: string, data: unknown): void
  device(): {limits: DeviceLimits; simultaneousAudioVideo: boolean; glassesBattery: number | null}
  /** Runs `fn` soon; the delivery queues drain through it. */
  schedule(fn: () => void): void
}

type Stream = {id: string; packageName: string; source: "video" | "audio"; remote: boolean; unsubscribe: () => void; seq: number; dropped: number; terminationTraced?: boolean; referenceFrames?: number; withReference?: number}

const BOTH_MESSAGE = "当前眼镜不能同时看和听，请先停止另一种采集。"
const denied = (permission: string) => new ContractFailure(contractError("aios.error.permission_denied", `Missing ${permission}`, {missing_permissions: [permission]}))

/** Newest-N queue with a drop counter: what `keep_latest` means on this side of the bridge. */
export class LatestQueue<T> {
  private items: T[] = []
  dropped = 0
  constructor(private readonly keep: number) {}
  push(item: T) {
    this.items.push(item)
    while (this.items.length > this.keep) {this.items.shift(); this.dropped++}
  }
  shift(): T | undefined {return this.items.shift()}
  get size() {return this.items.length}
}

export class PerceptionMiniappAdapter {
  private readonly streams = new Map<string, Stream>()
  private readonly generations = new Map<string, number>()
  private lifecycle = 0
  private readonly stops: Array<() => void> = []
  constructor(private readonly deps: AdapterDeps) {
    this.start()
  }
  start() {
    if (this.stops.length) return
    const deps = this.deps
    this.stops.push(deps.backend.onEvent((owner, event) => deps.forward(owner, PERCEPTION_STREAM.EVENT, event)))
    this.stops.push(deps.backend.onStateChanged((owner, change) => deps.forward(owner, PERCEPTION_STREAM.STATE, change)))
  }
  close() {
    this.lifecycle++
    for (const stop of this.stops.splice(0)) stop()
    for (const id of [...this.streams.keys()]) this.stopStream(id)
  }
  /** Streams currently open, for diagnostics. */
  openStreams(): Array<{id: string; packageName: string; source: "video" | "audio"}> {
    return [...this.streams.values()].map(s => ({id: s.id, packageName: s.packageName, source: s.source}))
  }

  /** The engine hook: one request in, one result (or a ContractFailure) out. */
  async request(packageName: string, payload: Record<string, unknown>): Promise<unknown> {
    switch (payload.type) {
      case PERCEPTION_REQUEST.PROGRAM_REPORT: {
        const stream=this.streams.get(String(payload.stream_id))
        if(!stream||!stream.remote||stream.source!=="video"||stream.packageName!==packageName||!this.deps.programs)throw denied("aios.permission.camera")
        const current=async()=>{if(this.streams.get(stream.id)!==stream||!(await this.allowDelivery(stream,"aios.permission.camera",stream.seq+1)))throw denied("aios.permission.camera")}
        await current()
        if(!payload.report||typeof payload.report!=="object"||Array.isArray(payload.report))throw new ContractFailure(contractError("aios.error.invalid_payload","report required"))
        return this.deps.programs.report(packageName,stream.id,payload.report as Record<string,unknown>,current)
      }
      case PERCEPTION_REQUEST.STREAM_START: return this.startStream(packageName, payload.request)
      case PERCEPTION_REQUEST.STREAM_STOP: {
        const id = payload.stream_id
        if (typeof id !== "string") throw new ContractFailure(contractError("aios.error.invalid_payload", "stream_id is required"))
        const stream = this.streams.get(id)
        if (stream && stream.packageName === packageName) this.stopStream(id)
        return undefined
      }
      case PERCEPTION_REQUEST.SUBSCRIBE: {
        const parsed = validateSubscription(payload.subscription)
        if (!parsed.ok) throw new ContractFailure(parsed.error)
        const result = await this.deps.backend.subscribe(packageName, parsed.value, {grantedManifestPermissions: await this.deps.granted(packageName)})
        if (!result.ok) throw new ContractFailure(result.error)
        return result.value
      }
      case PERCEPTION_REQUEST.PAUSE: {
        const parsed = validatePauseRequest(payload.request)
        if (!parsed.ok) throw new ContractFailure(parsed.error)
        const result = await this.deps.backend.pause(packageName, parsed.value.subscription_id, parsed.value.for_ms)
        if (!result.ok) throw new ContractFailure(result.error)
        return result.value
      }
      case PERCEPTION_REQUEST.RESUME: {
        const parsed = validateIdRequest(payload.request)
        if (!parsed.ok) throw new ContractFailure(parsed.error)
        const result = await this.deps.backend.resume(packageName, parsed.value.subscription_id)
        if (!result.ok) throw new ContractFailure(result.error)
        return result.value
      }
      case PERCEPTION_REQUEST.UNSUBSCRIBE: {
        const parsed = validateIdRequest(payload.request)
        if (!parsed.ok) throw new ContractFailure(parsed.error)
        const result = await this.deps.backend.unsubscribe(packageName, parsed.value.subscription_id)
        if (!result.ok) throw new ContractFailure(result.error)
        return undefined
      }
      case PERCEPTION_REQUEST.LIST: return this.deps.backend.list(packageName)
      case PERCEPTION_REQUEST.READ_SIGNAL: return this.read(packageName, payload.signal)
      default: throw new ContractFailure(contractError("aios.error.unsupported_operation", `Unknown perception request ${String(payload.type)}`))
    }
  }

  /** The miniapp went away: its streams close and its runtime subscriptions end. */
  unregistered(packageName: string) {
    this.generations.set(packageName, (this.generations.get(packageName) ?? 0) + 1)
    for (const stream of [...this.streams.values()]) if (stream.packageName === packageName) this.stopStream(stream.id)
    this.deps.backend.removeOwner(packageName)
  }

  private async read(packageName: string, signal: unknown): Promise<SignalReading> {
    if (typeof signal !== "string") throw new ContractFailure(contractError("aios.error.invalid_payload", "signal is required"))
    const definition = signalById(signal)
    if (!definition) throw new ContractFailure(contractError("aios.error.unknown_signal", `Unknown signal ${signal}`))
    const generation = this.generations.get(packageName) ?? 0
    const lifecycle = this.lifecycle
    const permitted = !definition.permission || (await this.permission(packageName, definition.permission, `read_${this.deps.id()}`)).allowed
    if (lifecycle !== this.lifecycle || generation !== (this.generations.get(packageName) ?? 0)) throw denied(definition.permission ?? "aios.permission.status")
    return this.deps.hub.read(signal, permitted)
  }

  private async permission(packageName: string, permission: string, useId: string): Promise<{allowed: boolean; remote: boolean}> {
    if (this.deps.sensorUse) {
      try {
        const allowed = await this.deps.sensorUse(packageName, permission, useId)
        if (allowed !== undefined) return {allowed, remote: true}
      } catch {return {allowed: false, remote: true}}
    }
    return {allowed: missingContractPermissions([permission], await this.deps.granted(packageName)).length === 0, remote: false}
  }

  private trace(event: Parameters<NonNullable<AdapterDeps["trace"]>>[0]) {
    try {this.deps.trace?.(event); this.deps.log?.("AIOS_PROGRAM_STREAM_DIAGNOSTIC", event)} catch { /* Diagnostics must not affect delivery. */ }
  }
  private async allowDelivery(stream: Stream, permission: string, sequence: number): Promise<boolean> {
    let cause = "permission_false"
    try {
      const allowed = await this.deps.sensorUse?.(stream.packageName, permission, `${stream.id}_${sequence}`)
      if (allowed === true && this.streams.get(stream.id) === stream) return true
      if (this.streams.get(stream.id) !== stream) cause = "local_stream_replaced"
    } catch {cause = "permission_error"}
    if (!stream.terminationTraced) {
      stream.terminationTraced = true
      this.trace({stage: "managed_stream.terminated", stream_id: stream.id, cause})
    }
    this.stopStream(stream.id)
    return false
  }

  private async startStream(packageName: string, request: unknown): Promise<StreamOpened> {
    const parsed = validateStreamRequest(request)
    if (!parsed.ok) throw new ContractFailure(parsed.error)
    const generation = this.generations.get(packageName) ?? 0
    const lifecycle = this.lifecycle
    const permission = parsed.value.source === "video" ? "aios.permission.camera" : "aios.permission.microphone"
    const id = `str_${parsed.value.source}_${this.deps.id()}`
    const access = await this.permission(packageName, permission, id)
    if (!access.allowed || lifecycle !== this.lifecycle || generation !== (this.generations.get(packageName) ?? 0)) throw denied(permission)
    const device = this.deps.device()
    const power = powerState(device.glassesBattery)
    if (parsed.value.source === "video") {
      if (!device.simultaneousAudioVideo && this.deps.bus.wantsAudio()) throw new ContractFailure(contractError("aios.error.unsupported_operation", BOTH_MESSAGE))
      if (power === "suspended") throw new ContractFailure(contractError("aios.error.unsupported_operation", "眼镜电量过低，暂时不能持续取画面。", {retryable: true}))
      const budget = clampVideo(parsed.value.video ?? {}, {kind: "miniapp", device: device.limits, power})
      const queue = new LatestQueue<PerceptionFrame>(budget.keep_latest)
      const traced = new Set<string>()
      const phase = (stage: string) => {
        if (traced.has(stage)) return
        traced.add(stage)
        try {this.deps.log?.("AIOS_SHARED_VIDEO_DELIVERY", {stage, stream_id: id})} catch {}
      }
      let draining = false
      const drain = () => {
        phase("drain")
        const stream = this.streams.get(id)
        const frame = queue.shift()
        if (!stream || !frame) {draining = false; return}
        const deliver = () => {
          if (this.streams.get(id) !== stream) {draining = false; return}
          const chunk: StreamChunk = {schema_version: SCHEMA_VERSION, stream_id: id, seq: ++stream.seq, captured_at: this.epoch(frame.monotonicMs),
            ...(queue.dropped > stream.dropped ? {dropped_before: queue.dropped - stream.dropped} : {}), source: "video", mime: "image/jpeg",
            width: frame.width ?? 0, height: frame.height ?? 0, data_base64: frame.data}
          if (stream.remote) {
            const reality = this.deps.programs?.references(frame, packageName, id) ?? []
            if (reality.length) (chunk as any).reality = reality.map(reference => ({...reference, ...(reference.expires_at_ms === undefined ? {} : {expires_at_ms: this.epoch(reference.expires_at_ms)})}))
            stream.referenceFrames = (stream.referenceFrames ?? 0) + 1
            stream.withReference = (stream.withReference ?? 0) + (reality.length ? 1 : 0)
            if (stream.referenceFrames === 1 || stream.referenceFrames % 20 === 0) this.trace({stage: "managed_stream.frames", stream_id: id,
              frames: stream.referenceFrames, with_reference: stream.withReference, without_reference: stream.referenceFrames - stream.withReference})
          }
          stream.dropped = queue.dropped
          this.deps.forward(packageName, `${PERCEPTION_STREAM.CHUNK}:${id}`, chunk)
          phase("forwarded")
          draining = false
          if (queue.size) {draining = true; this.deps.schedule(drain)}
        }
        if (stream.remote) void this.allowDelivery(stream, permission, stream.seq + 1).then(allowed => {if (allowed) deliver(); else draining = false})
        else deliver()
      }
      const unsubscribe = this.deps.bus.subscribe({id: `miniapp:${packageName}:${id}`, video: {rule: ruleFromFps(budget.fps), frame: frame => {
        phase("queued")
        queue.push(frame)
        if (!draining) {draining = true; this.deps.schedule(drain)}
        return true
      }}})
      this.streams.set(id, {id, packageName, source: "video", remote: access.remote, unsubscribe, seq: 0, dropped: 0})
      return {schema_version: SCHEMA_VERSION, stream_id: id, source: "video", video: {fps: budget.fps, max_resolution: budget.max_resolution, keep_latest: budget.keep_latest}, adjustments: budget.adjustments}
    }
    if (!device.simultaneousAudioVideo && this.deps.bus.wantsVideo()) throw new ContractFailure(contractError("aios.error.unsupported_operation", BOTH_MESSAGE))
    const chunkMs: AudioChunkMs = parsed.value.audio?.chunk_ms ?? 40
    const sink = this.audioSink(packageName, id, chunkMs)
    const unsubscribe = this.deps.bus.subscribe({id: `miniapp:${packageName}:${id}`, audio: sink})
    this.streams.set(id, {id, packageName, source: "audio", remote: access.remote, unsubscribe, seq: 0, dropped: 0})
    return {schema_version: SCHEMA_VERSION, stream_id: id, source: "audio", audio: {sample_rate_hz: 16000, format: "pcm_s16le", chunk_ms: chunkMs}, adjustments: []}
  }

  /** Re-cuts the shared PCM into fixed chunks; a capture gap discards the partial chunk instead of gluing sound together. */
  private audioSink(packageName: string, id: string, chunkMs: AudioChunkMs): AudioSink {
    const chunkBytes = chunkMs * 32
    let buffer = Buffer.alloc(0)
    let bufferEnd = 0
    const queue = new LatestQueue<StreamChunk>(2)
    let draining = false
    const drain = () => {
      const stream = this.streams.get(id)
      const chunk = queue.shift()
      if (!stream || !chunk) {draining = false; return}
      draining = true
      void this.allowDelivery(stream, "aios.permission.microphone", chunk.seq).then(allowed => {
        const current = allowed && this.streams.get(id) === stream
        if (current) {
          const dropped = queue.dropped - stream.dropped
          this.deps.forward(packageName, `${PERCEPTION_STREAM.CHUNK}:${id}`, {...chunk, ...(dropped ? {dropped_before: dropped} : {})})
          stream.dropped = queue.dropped
        }
        draining = false
        if (current && queue.size) {draining = true; this.deps.schedule(drain)}
      })
    }
    return {
      pcm: (bytes, _startMs, endMs) => {
        const stream = this.streams.get(id)
        if (!stream) return
        const duration = bytes.length / 32
        if (buffer.length && Math.abs(endMs - duration - bufferEnd) > 150) buffer = Buffer.alloc(0)
        buffer = Buffer.concat([buffer, bytes])
        bufferEnd = endMs
        let offset = 0
        while (buffer.length - offset >= chunkBytes) {
          // Buffer.slice preserves the browser Buffer prototype on Hermes;
          // Uint8Array.subarray can stringify as comma-separated samples instead of base64.
          const slice = buffer.slice(offset, offset + chunkBytes)
          offset += chunkBytes
          const remainingMs = (buffer.length - offset) / 32
          const chunk: StreamChunk = {schema_version: SCHEMA_VERSION, stream_id: id, seq: ++stream.seq, captured_at: this.epoch(bufferEnd - remainingMs),
            source: "audio", mime: "audio/pcm", samples: chunkMs * 16, data_base64: slice.toString("base64")}
          if (stream.remote) {
            queue.push(chunk)
            if (!draining) drain()
          } else this.deps.forward(packageName, `${PERCEPTION_STREAM.CHUNK}:${id}`, chunk)
        }
        buffer = buffer.slice(offset)
      },
      paused: () => {buffer = Buffer.alloc(0)},
    }
  }

  private stopStream(id: string) {
    const stream = this.streams.get(id)
    if (!stream) return
    this.deps.programs?.revoke(id)
    this.streams.delete(id)
    stream.unsubscribe()
  }
  private epoch(monotonicMs: number) {return Math.round(this.deps.epochNow() - (this.deps.now() - monotonicMs))}
}
