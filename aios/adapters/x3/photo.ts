import {Buffer} from "buffer"
import type {MediaStore, CapturedMedia} from "../../platform/media-store"
import type {X3Session} from "./session"
import {X3Error, type Json} from "./wire"

export const MAX_X3_JPEG_BYTES = 192 * 1024
export interface X3PhotoPorts {
  session: Pick<X3Session, "request">
  deviceId: string
  sdkVersion: string
  current(): boolean
  /** Phone monotonic milliseconds, never wall clock or glasses elapsed time. */
  now(): number
  files: {
    /** Allocate a new temporary path. For explicit save, use the MediaStore captureId
     * in its approved staging directory; otherwise generate a unique transient path.
     * Never reuse an existing user/media file. */
    createUri(owner: string, request: string, captureId?: string): string
    write(uri: string, base64: string): Promise<void>
    remove(uri: string): Promise<void>
  }
}
export type X3Photo = CapturedMedia & {
  owner: string
  request: string
  capturedElapsedNs: string
  captureLowerBoundMs: number
  release(): Promise<void>
}

/** Bounded structural validation, not a JPEG entropy decoder. No allocation before size checks. */
export function validateX3Photo(value: Json) {
  const invalid = (): never => {throw new X3Error("invalid_photo")}
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid()
  const {mime, base64, width, height, capturedElapsedNs} = value
  if (mime !== "image/jpeg" || typeof base64 !== "string" || !base64.length ||
      base64.length > Math.ceil(MAX_X3_JPEG_BYTES / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64) ||
      typeof width !== "number" || typeof height !== "number" || !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 16_777_216 ||
      typeof capturedElapsedNs !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(capturedElapsedNs)) return invalid()
  const bytes = Buffer.from(base64, "base64")
  if (bytes.length > MAX_X3_JPEG_BYTES || bytes.toString("base64") !== base64 || bytes.length < 4 ||
      bytes[0] !== 0xff || bytes[1] !== 0xd8) return invalid()
  let at = 2, frame = false, scan = false, entropy = false
  while (at < bytes.length) {
    if (bytes[at++] !== 0xff) {if (entropy) continue; return invalid()}
    while (bytes[at] === 0xff) at++
    if (at >= bytes.length) return invalid()
    const marker = bytes[at++]!
    if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue
    entropy = false
    if (marker === 0xd9) {
      if (!frame || !scan || at !== bytes.length) return invalid()
      return {base64, bytes: bytes.length, width, height, capturedElapsedNs}
    }
    if (marker === 0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || at + 2 > bytes.length) return invalid()
    const length = bytes.readUInt16BE(at)
    if (length < 2 || at + length > bytes.length) return invalid()
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (frame || length < 11 || bytes[at + 2] !== 8 ||
          length !== 8 + 3 * bytes[at + 7]! || bytes[at + 7] === 0 ||
          bytes.readUInt16BE(at + 3) !== height || bytes.readUInt16BE(at + 5) !== width) return invalid()
      frame = true
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return invalid()
    if (marker === 0xda) {
      if (!frame || length < 8 || length !== 6 + 2 * bytes[at + 2]!) return invalid()
      scan = true; entropy = true
    }
    at += length
  }
  return invalid()
}

function live(ports: X3PhotoPorts, signal?: AbortSignal) {
  if (signal?.aborted) throw new X3Error("cancelled")
  if (!ports.current()) throw new X3Error("device_changed")
}

/** Caller waits for the bounded session request, JPEG validation and temporary write.
 * Session deadline includes BLE queueing; synchronous validation is capped at 192 KiB.
 * No gallery/index lock on ordinary look. release is required when the consumer finishes.
 * Request start is only a conservative capture lower bound under the fresh one-shot
 * bridge contract; elapsedNs is retained as provenance, never subtracted from phone time.
 * frame_age_ms is an upper bound, not measured exposure freshness or delivery latency.
 */
export async function captureX3Photo(ports: X3PhotoPorts, owner: string, request: string, signal?: AbortSignal, captureId?: string): Promise<X3Photo> {
  live(ports, signal)
  if (!owner || !request || !ports.deviceId) throw new X3Error("invalid_photo_identity")
  const deviceId = ports.deviceId, sdkVersion = ports.sdkVersion
  const check = () => {live(ports, signal); if (ports.deviceId !== deviceId) throw new X3Error("device_changed")}
  const started = ports.now()
  const value = await ports.session.request("photo.capture", {}, signal)
  check()
  const photo = validateX3Photo(value)
  const uri = ports.files.createUri(owner, request, captureId)
  let released = false
  const release = async () => {if (!released) {await ports.files.remove(uri); released = true}}
  try {
    check()
    await ports.files.write(uri, photo.base64)
    check()
    const elapsed = ports.now() - started
    if (!Number.isFinite(elapsed) || elapsed < 0) throw new X3Error("invalid_photo_clock")
    return {owner, request, uri, bytes: photo.bytes, width: photo.width, height: photo.height,
      mime_type: "image/jpeg", source: "native_photo", device_id: deviceId, sdk_version: sdkVersion,
      elapsed_ms: elapsed, frame_age_ms: elapsed, capturedElapsedNs: photo.capturedElapsedNs,
      captureLowerBoundMs: started, release}
  } catch (error) {await release(); throw error}
}

/** Explicit save waits additionally for existing MediaStore import/index transaction.
 * Only newly created assets are removed after cancellation; idempotent replay is untouched.
 */
export async function saveX3Photo(ports: X3PhotoPorts, store: Pick<MediaStore, "capture" | "remove">,
  owner: string, request: string, signal?: AbortSignal) {
  live(ports, signal)
  if (!owner || !request || !ports.deviceId) throw new X3Error("invalid_photo_identity")
  const deviceId = ports.deviceId
  const check = () => {live(ports, signal); if (ports.deviceId !== deviceId) throw new X3Error("device_changed")}
  let temporary: X3Photo | undefined
  let created = false
  const started = ports.now()
  let producerStarted: number | undefined, producerFinished: number | undefined
  try {
    const asset = await store.capture(owner, request, async id => {
      live(ports, signal)
      producerStarted = ports.now()
      temporary = await captureX3Photo(ports, owner, request, signal, id)
      producerFinished = ports.now()
      created = true
      check()
      return temporary
    })
    try {
      if (temporary) {await temporary.release(); temporary = undefined}
      check()
      if (asset.device_id !== deviceId || asset.owner !== owner || asset.request_key !== request)
        throw new X3Error("photo_identity_changed")
      // One metadata record on this X3 path, using the same monotonic clock.
      // Keep persistence/cleanup behavior intact; no image, owner or request key.
      // Idempotent replays have no producer phase, so missing timings stay null.
      const finished = ports.now()
      try {console.info("AIOS_X3_CAPTURE_STAGES " + JSON.stringify({
        assetId: asset.id, reused: !created,
        preCaptureMs: producerStarted === undefined ? null : producerStarted - started,
        captureMs: producerStarted === undefined || producerFinished === undefined ? null : producerFinished - producerStarted,
        postCaptureMs: producerFinished === undefined ? null : finished - producerFinished,
        totalMs: finished - started,
      }))} catch { /* Diagnostics must not change capture ownership or outcome. */ }
      return asset
    } catch (error) {
      if (created) await store.remove(asset.id, owner)
      throw error
    }
  } finally {await temporary?.release()}
}
