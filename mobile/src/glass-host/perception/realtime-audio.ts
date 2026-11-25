import type {AudioCaptureMetadata} from "./audio-capture-clock"
import {Buffer} from "buffer"
import {sha256Bytes} from "../code/sha256"
import {realityTiming} from "../diagnostics/reality-timing"
import type {AudioSink, Subscriber} from "./bus"

const OWNER = "aios.reality.realtime-audio"
const ROOT = "/api/v1/phone/perception/realtime-node/report"
const MAX_BUFFERED_MS = 2000 // Includes in-flight, queued and partial PCM; independent of transport packet size.
const validPacketMs = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 1000 && value % 100 === 0
export type AudioInputConfig = {enabled: true; format: "pcm_s16le"; sample_rate: 16000; channels: 1; packet_ms: number}
export function validateAudioInput(value: unknown): asserts value is AudioInputConfig | undefined {
  if (value === undefined) return
  const c = value as Partial<AudioInputConfig> | null
  if (!c || c.enabled !== true || c.format !== "pcm_s16le" || c.sample_rate !== 16000 || c.channels !== 1 || !validPacketMs(c.packet_ms))
    throw Error("REALITY_AUDIO_CONFIG_INVALID")
}
export type AudioAuthority = {lease: string; clientSession: string; source: string; account: string;
  configuration: {node_id: string; session_id: string; revision: number}}
type AudioPacket = {id: string; source: string; generation: string; start_ms: number; end_ms: number;
  format: "pcm_s16le"; sample_rate: 16000; channels: 1; pcm: string; sha256: string; capture?: AudioCaptureMetadata}
type Deps = {
  bus: {subscribe(s: Subscriber): () => void; unsubscribe(id: string): void}
  now(): number
  allowed(): boolean
  account(): string
  request(path: string, method: "POST", body: unknown, signal: AbortSignal): Promise<unknown>
  error(error: unknown): void
  log(event: string, detail: Record<string, unknown>): void
}
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" ? v as Record<string, unknown> : {}

/** Shared microphone consumer, not a recorder. PCM callbacks never await uploads.
 * One ordered upload at a time; overload/discontinuity advances generation and
 * aborts old work instead of pretending a dropped syllable is continuous audio.
 * Epoch fences prevent late requests from affecting a replacement configuration.
 */
export class RealtimeAudioController {
  private authority: AudioAuthority | null = null
  private epoch = 0
  private generationCounter = Date.now()
  private get generation() {return `audio-${this.generationCounter}`}
  private sequence = 0
  private loggedEncodingGeneration: string | null = null
  private buffer = Buffer.alloc(0)
  private bufferedEnd: number | null = null
  private captureMetadata: AudioCaptureMetadata | undefined
  private lastCaptureEnd: number | null = null
  private queue: AudioPacket[] = []
  private abort: AbortController | null = null
  private job: Promise<void> | null = null
  private inFlightMs = 0
  private packetMs = 100
  constructor(private deps: Deps) {}
  configure(authority: AudioAuthority, packetMs = 100) {
    if (!validPacketMs(packetMs)) throw Error("REALITY_AUDIO_CONFIG_INVALID")
    if (JSON.stringify(this.authority) === JSON.stringify(authority) && this.packetMs === packetMs) return
    this.stop()
    this.packetMs = packetMs
    this.authority = authority
    const sink: AudioSink = {pcm: (bytes, start, end, capture) => this.pcm(bytes, start, end, capture), paused: () => this.discontinuity("source_paused")}
    this.deps.bus.subscribe({id: OWNER, audio: sink})
  }
  stop() {
    this.authority = null
    this.deps.bus.unsubscribe(OWNER)
    this.discontinuity("authority_changed")
  }
  async stopAndDrain() {this.stop(); await this.job}
  private allowed() {return this.deps.allowed() && this.authority?.account === this.deps.account()}
  tick() {if (this.authority && !this.allowed()) this.stop()}
  private discontinuity(reason: string) {
    ++this.epoch; ++this.generationCounter
    this.abort?.abort(); this.queue = []; this.buffer = Buffer.alloc(0); this.bufferedEnd = null; this.lastCaptureEnd = null; this.captureMetadata = undefined
    this.deps.log("AIOS_REALITY_AUDIO_GAP", {reason, generation: this.generation})
  }
  private pcm(bytes: Uint8Array, startMs: number, endMs: number, capture?: AudioCaptureMetadata) {
    if (!this.authority) return
    if (!this.allowed()) {this.stop(); return}
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs ||
      !bytes.length || bytes.length % 2 || bytes.length > MAX_BUFFERED_MS * 32 || Math.abs(endMs - startMs - bytes.length / 32) > 1) {
      this.discontinuity("invalid_pcm"); return
    }
    if (capture && this.captureMetadata && capture.stream !== this.captureMetadata.stream) this.discontinuity("capture_restarted")
    if (this.lastCaptureEnd !== null && (Math.abs(startMs - this.lastCaptureEnd) > 150 || endMs <= this.lastCaptureEnd)) this.discontinuity("capture_gap")
    this.captureMetadata = capture
    this.lastCaptureEnd = endMs
    // Native callers supply sample-position clock metadata; legacy callers remain
    // explicitly receipt-based. Continue the sample clock without per-packet reanchoring.
    if (this.bufferedEnd === null) this.bufferedEnd = Math.round(startMs)
    const queuedMs = this.queue.reduce((ms, packet) => ms + packet.end_ms - packet.start_ms, 0)
    if (queuedMs + this.inFlightMs + (this.buffer.length + bytes.length) / 32 > MAX_BUFFERED_MS) {this.discontinuity("upload_overflow"); return}
    this.buffer = Buffer.concat([this.buffer, bytes]); this.bufferedEnd += bytes.length / 32
    const packetBytes = this.packetMs * 32
    while (this.buffer.length >= packetBytes) {
      // Hermes may return plain Uint8Array from subarray; never call its toString as base64.
      const slice = Buffer.from(this.buffer.subarray(0, packetBytes))
      this.buffer = Buffer.from(this.buffer.subarray(packetBytes))
      const end = Math.round(this.bufferedEnd - this.buffer.length / 32)
      const pcm = slice.toString("base64"), hash = sha256Bytes(slice)
      if (pcm.length !== 4 * Math.ceil(packetBytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(pcm)) {
        this.deps.log("AIOS_REALITY_AUDIO_ENCODING_ERROR", {code:"PCM_BASE64_INVALID", bytes:slice.length, base64_chars:pcm.length})
        this.discontinuity("encoding_invalid"); return
      }
      if (this.loggedEncodingGeneration !== this.generation) {
        this.loggedEncodingGeneration = this.generation
        this.deps.log("AIOS_REALITY_AUDIO_ENCODING", {generation:this.generation, bytes:slice.length,
          expected_bytes:packetBytes, base64_chars:pcm.length, sha256:hash, code:"PCM_BASE64_READY"})
      }
      this.queue.push({id: `${this.authority.clientSession}-audio-${++this.sequence}`, source: this.authority.source,
        generation: this.generation, start_ms: end - this.packetMs, end_ms: end, format: "pcm_s16le", sample_rate: 16000, channels: 1,
        pcm, sha256: hash, ...(capture ? {capture} : {})})
    }
    this.pump()
  }
  private pump() {
    if (this.job || !this.authority || !this.queue.length) return
    const epoch = this.epoch, authority = this.authority
    const job = (async () => {
      while (epoch === this.epoch && this.authority === authority && this.queue.length) {
        if (!this.allowed()) {this.stop(); return}
        const {capture, ...audio} = this.queue.shift()!, abort = new AbortController()
        this.abort = abort; this.inFlightMs = audio.end_ms - audio.start_ms
        const sample = {lease: authority.lease, session: authority.clientSession, source: audio.source, id: audio.id,
          at: audio.end_ms, inputKind: "audio" as const, audioStartMs: audio.start_ms, audioEndMs: audio.end_ms,
          ...(capture ? {anchorLowerMs:audio.end_ms+(capture.lowerErrorMs??0),anchorUpperMs:audio.end_ms+capture.uncertaintyMs,anchorBasis:capture.basis} : {})}
        const before = this.deps.now(), wall = Date.now(), after = this.deps.now()
        const clock = {basis: "phone_js_clock_pair", source_now_ms: (before + after) / 2, wall_now_ms: wall, uncertainty_ms: Math.max(1, after - before)}
        realityTiming.input(authority.account, sample, this.deps.now())
        try {
          const raw = await this.deps.request(ROOT, "POST", {lease_id: authority.lease, configuration: authority.configuration, kind: "audio", audio, clock}, abort.signal)
          if (epoch !== this.epoch || this.authority !== authority) return
          const receipt = object(raw)
          if (receipt.accepted !== true || receipt.id !== audio.id) throw Error("REALITY_AUDIO_UPLOAD_REJECTED")
          realityTiming.acknowledged(authority.account, sample, receipt, this.deps.now())
        } catch (error) {
          if (epoch === this.epoch && this.authority === authority) {
            realityTiming.failed(authority.account, sample)
            const rawCode = object(error).code
            const code = typeof rawCode === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(rawCode) ? rawCode : "AUDIO_UPLOAD_FAILED"
            this.deps.log("AIOS_REALITY_AUDIO_UPLOAD_ERROR", {code,packet_end:audio.end_ms,source_now:clock.source_now_ms,clock_lead_ms:audio.end_ms-clock.source_now_ms})
            this.deps.log("AIOS_REALITY_AUDIO_GAP", {reason:"upload_failed", generation:this.generation}); this.stop(); this.deps.error(error)
          }
          return
        } finally {if (this.abort === abort) this.abort = null; this.inFlightMs = 0}
      }
    })().finally(() => {if (this.job === job) this.job = null; this.pump()})
    this.job = job
  }
  snapshot() {return {active: !!this.authority, generation: this.generation, queued: this.queue.length, inFlight: this.inFlightMs > 0, packetMs: this.packetMs, bufferedMs: this.inFlightMs + this.buffer.length / 32 + this.queue.reduce((ms, packet) => ms + packet.end_ms - packet.start_ms, 0)}}
}
