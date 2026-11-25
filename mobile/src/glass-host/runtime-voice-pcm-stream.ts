/** Experimental transport only; not wired to Host, Gateway, or a TTS provider.
 * RuntimeVoicePlayback remains responsible for formal-output filtering, deduplication and priority.
 * The caller binds the response to this immutable identity and aborts its signal on cancellation.
 * A native sink must preserve the selected-glasses route guards; generic phone fallback is invalid.
 */
export type PcmSpeechIdentity = Readonly<{sessionId: string; outputId: string; token: string}>
export type PcmSpeechFormat = Readonly<{encoding: "pcm_s16le"; sampleRate: 16000 | 24000 | 48000; channels: 1}>
export type PcmSpeechSink = {
  open(streamId: string, sampleRate: number, channels: number, volume: number): Promise<void>
  write(streamId: string, base64: string): Promise<{bufferedMs: number}>
  close(streamId: string): Promise<{durationMs: number}>
  abort(streamId: string): Promise<void>
}
export type PcmSpeechTiming = PcmSpeechIdentity & {
  event: "request_started" | "response_headers" | "first_body_byte" | "first_pcm_chunk_ready" |
    "first_native_write_dispatched" | "first_native_write_resolved" | "stream_completed" | "stream_cancelled"
  monotonicMs: number
  elapsedMs: number
  receivedBytes: number
  // Native write resolves after enqueue/backpressure. Neither timestamp proves audible playback.
  scope: "javascript_transport_not_audiotrack_or_acoustic"
}
export class PcmSpeechStreamError extends Error {
  constructor(readonly code: string) {super(code); this.name = "PcmSpeechStreamError"}
}

const MAX_NETWORK_CHUNK_BYTES = 256 * 1024
const MAX_AUDIO_MS = 60_000
const DEFAULT_IDLE_MS = 10_000
const DEFAULT_TOTAL_MS = 60_000
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
// Avoid Buffer / btoa requirements in the React Native runtime; each input is at most 20ms PCM.
function base64(bytes: Uint8Array): string {
  let result = ""
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!, b = bytes[index + 1], c = bytes[index + 2]
    const word = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    result += alphabet[(word >>> 18) & 63]! + alphabet[(word >>> 12) & 63]! +
      (b === undefined ? "=" : alphabet[(word >>> 6) & 63]!) + (c === undefined ? "=" : alphabet[word & 63]!)
  }
  return result
}

/** Pull one network chunk at a time and await every native write; never collect a complete file.
 * `response` must request raw signed 16-bit little-endian mono PCM at `format.sampleRate`.
 * There is no WAV decoder, resampler, sentence generator, retry, or separate conversation here.
 * This immediate-chunk baseline has no startup jitter buffer and does not promise gap-free playback.
 * React Native's production HTTP streaming support must be verified before wiring this helper.
 */
export async function playExperimentalPcmSpeech(options: {
  identity: PcmSpeechIdentity
  format: PcmSpeechFormat
  response: (signal: AbortSignal) => Promise<Response>
  signal: AbortSignal
  isCurrent: (identity: PcmSpeechIdentity) => boolean
  sink: PcmSpeechSink
  now?: () => number
  timing?: (value: PcmSpeechTiming) => void
  // Smaller budgets are useful for experiments; callers cannot disable or enlarge these bounds.
  idleTimeoutMs?: number
  totalTimeoutMs?: number
}): Promise<{state: "completed" | "cancelled"; receivedBytes: number; durationMs?: number}> {
  const identity = Object.freeze({...options.identity})
  const format = Object.freeze({...options.format})
  const fail = (code: string): never => {throw new PcmSpeechStreamError(code)}
  for (const value of Object.values(identity)) if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(value)) fail("invalid_speech_identity")
  if (format.encoding !== "pcm_s16le" || format.channels !== 1 || ![16000, 24000, 48000].includes(format.sampleRate)) fail("unsupported_pcm_format")
  const budget = (value: number | undefined, limit: number) => {
    if (value === undefined) return limit
    if (!Number.isFinite(value) || value < 1 || value > limit) fail("invalid_stream_timeout")
    return value
  }
  const idleMs = budget(options.idleTimeoutMs, DEFAULT_IDLE_MS)
  const totalMs = budget(options.totalTimeoutMs, DEFAULT_TOTAL_MS)
  const now = options.now ?? (() => performance.now())
  const started = now(), streamId = `d21-pcm-${identity.token}`
  const controller = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let responseBody: ReadableStream<Uint8Array> | null = null
  let receivedBytes = 0, opened = false, completed = false, cancelled = false
  let abortError: PcmSpeechStreamError | undefined
  let rejectAbort!: (error: PcmSpeechStreamError) => void
  const aborted = new Promise<never>((_, reject) => {rejectAbort = reject})
  void aborted.catch(() => undefined)
  const emit = (event: PcmSpeechTiming["event"]) => {
    const monotonicMs = now()
    try {options.timing?.({...identity, event, monotonicMs, elapsedMs: monotonicMs - started,
      receivedBytes, scope: "javascript_transport_not_audiotrack_or_acoustic"})} catch {}
  }
  const abortNative = () => {try {void options.sink.abort(streamId).catch(() => undefined)} catch {}}
  const cancelBody = () => {try {void (reader ? reader.cancel() : responseBody?.cancel())?.catch(() => undefined)} catch {}}
  const abort = (code: string) => {
    if (abortError || completed) return
    abortError = new PcmSpeechStreamError(code)
    cancelled = code === "speech_cancelled"
    controller.abort()
    cancelBody()
    // Also abort pending open/write/close. An open that finishes late repeats this cleanup below.
    abortNative()
    rejectAbort(abortError)
  }
  const onAbort = () => abort("speech_cancelled")
  options.signal.addEventListener("abort", onAbort, {once: true})
  const timer = setTimeout(() => abort("speech_stream_timeout"), totalMs)
  const current = () => {
    if (options.signal.aborted || !options.isCurrent(identity)) abort("speech_cancelled")
    if (abortError) throw abortError
  }
  async function step<T>(operation: () => Promise<T>): Promise<T> {
    current()
    const idle = setTimeout(() => abort("speech_stream_idle_timeout"), idleMs)
    try {
      const result = await Promise.race([operation(), aborted])
      current()
      return result
    } finally {clearTimeout(idle)}
  }
  let firstBody = true, firstFrame = true, firstWrite = true
  const frame = new Uint8Array(format.sampleRate / 50 * 2) // Exactly 20ms, even at arbitrary network boundaries.
  let filled = 0
  async function write(bytes: Uint8Array) {
    if (firstFrame) {
      firstFrame = false
      if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
        String.fromCharCode(...bytes.subarray(8, 12)) === "WAVE") fail("wav_is_not_raw_pcm")
      emit("first_pcm_chunk_ready")
      await step(() => {
        const opening = options.sink.open(streamId, format.sampleRate, 1, 1)
        void opening.then(() => {if (controller.signal.aborted) abortNative()}).catch(() => undefined)
        return opening
      })
      opened = true
    }
    await step(async () => {
      if (firstWrite) emit("first_native_write_dispatched")
      const result = await options.sink.write(streamId, base64(bytes))
      current()
      if (!Number.isFinite(result.bufferedMs) || result.bufferedMs < 0 || result.bufferedMs > 10_000) fail("invalid_native_backlog")
      if (firstWrite) {firstWrite = false; emit("first_native_write_resolved")}
    })
  }
  try {
    current(); emit("request_started")
    const response = await step(async () => {
      const value = await options.response(controller.signal)
      responseBody = value.body
      if (controller.signal.aborted) void value.body?.cancel().catch(() => undefined)
      return value
    })
    current()
    emit("response_headers")
    // Explicit contract only. Never reinterpret a WAV/MP3/JSON/octet-stream body as PCM.
    if (!response.ok) {void response.body?.cancel().catch(() => undefined); fail("speech_http_error")}
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "audio/pcm") {
      void response.body?.cancel().catch(() => undefined); fail("speech_content_type_not_pcm")
    }
    for (const parameter of (response.headers.get("content-type") ?? "").split(";").slice(1)) {
      const [key, value] = parameter.trim().toLowerCase().split("=")
      if ((key === "rate" && Number(value) !== format.sampleRate) || (key === "channels" && Number(value) !== 1)) fail("speech_pcm_format_mismatch")
    }
    const body = response.body
    if (!body) throw new PcmSpeechStreamError("speech_body_missing")
    reader = body.getReader()
    while (true) {
      const chunk = await step(() => reader!.read())
      current()
      if (chunk.done) break
      const bytes = chunk.value
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_NETWORK_CHUNK_BYTES) fail("speech_network_chunk_too_large")
      if (!bytes.length) continue
      receivedBytes += bytes.length
      if (receivedBytes > format.sampleRate * 2 * MAX_AUDIO_MS / 1000) fail("speech_audio_too_long")
      if (firstBody) {firstBody = false; emit("first_body_byte")}
      for (let offset = 0; offset < bytes.length;) {
        const count = Math.min(frame.length - filled, bytes.length - offset)
        frame.set(bytes.subarray(offset, offset + count), filled)
        filled += count; offset += count
        if (filled === frame.length) {await write(frame); filled = 0}
      }
    }
    if (receivedBytes === 0) fail("speech_audio_empty")
    if (filled % 2) fail("speech_pcm_frame_truncated")
    if (filled) await write(frame.subarray(0, filled))
    const result = await step(() => options.sink.close(streamId))
    current()
    if (!Number.isFinite(result.durationMs) || result.durationMs < 0) fail("invalid_native_duration")
    completed = true
    emit("stream_completed")
    return {state: "completed", receivedBytes, durationMs: result.durationMs}
  } catch (error) {
    if (!abortError) abort("speech_stream_failed")
    if (cancelled) {emit("stream_cancelled"); return {state: "cancelled", receivedBytes}}
    throw error
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener("abort", onAbort)
    if (!completed) {cancelBody(); if (opened) abortNative()}
    try {reader?.releaseLock()} catch {}
  }
}
