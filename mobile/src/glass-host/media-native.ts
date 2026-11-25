import {BgTimer} from "../../modules/engine/src/utils/timers"
import * as fs from "expo-file-system/legacy"
import "react-native-get-random-values"
import {MediaStore, type MediaIO, type MediaAsset} from "../../../aios/platform/media-store"
import {requireMetaNative} from "./meta-native"

export const mediaId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
const root = `${fs.documentDirectory}aios-media/`
const assets = `${root}assets/`
const staging = `${fs.documentDirectory}aios-meta-capture/`
const checkedId = (id: string) => {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(id)) throw new Error("INVALID_ASSET_ID")
  return id
}
const io: MediaIO = {
  async load() {
    const saved = await requireMetaNative().mediaReadIndex()
    await fs.makeDirectoryAsync(assets, {intermediates: true})
    return saved === null ? null : JSON.parse(saved)
  },
  async save(state) {
    await requireMetaNative().mediaWriteIndex(JSON.stringify(state))
  },
  async importCapture(id, uri, bytes, mimeType) {
    const ext = mimeType === "video/mp4" ? "mp4" : "jpg"
    checkedId(id)
    const normalized = uri.replace(/^file:\/(?!\/)/, "file:///")
    if (normalized !== `${staging}${id}.${ext}`) throw new Error("UNOWNED_CAPTURE")
    const info = await fs.getInfoAsync(normalized)
    if (!info.exists || info.isDirectory || info.size !== bytes) throw new Error("INVALID_CAPTURE_BYTES")
    const destination = `${assets}${id}.${ext}`
    await fs.moveAsync({from: normalized, to: destination})
    return destination
  },
  async exists(id) {
    return (await fs.getInfoAsync(`${assets}${checkedId(id)}.jpg`)).exists || (await fs.getInfoAsync(`${assets}${checkedId(id)}.mp4`)).exists
  },
  async remove(id) {
    checkedId(id)
    for (const ext of ["jpg", "mp4"]) {
      await fs.deleteAsync(`${assets}${id}.${ext}`, {idempotent: true})
      await fs.deleteAsync(`${staging}${id}.${ext}`, {idempotent: true})
    }
  },
  async upload(job, asset, signal) {
    if (signal.aborted) throw new Error("CANCELLED")
    const task = fs.createUploadTask(job.destination, asset.uri, {
      httpMethod: "POST",
      uploadType: fs.FileSystemUploadType.BINARY_CONTENT,
      headers: {"Content-Type": asset.mime_type, "Idempotency-Key": job.id, "X-AIOS-Asset-ID": asset.id},
    })
    const cancelTask = () => { void task.cancelAsync().catch(() => {}) }
    let rejectCancellation: (error: Error) => void = () => {}
    const cancelled = new Promise<never>((_, reject) => { rejectCancellation = reject })
    const cancel = () => { cancelTask(); rejectCancellation(new Error("CANCELLED")) }
    signal.addEventListener("abort", cancel)
    let deadline: ReturnType<typeof BgTimer.setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      deadline = BgTimer.setTimeout(() => {
        cancelTask()
        reject(new Error("UPLOAD_TIMEOUT"))
      }, 60000)
    })
    try {
      if (signal.aborted) cancel()
      const result = await Promise.race([task.uploadAsync(), timeout, cancelled])
      if (!result) throw new Error("CANCELLED")
      return result.status
    } finally {
      signal.removeEventListener("abort", cancel)
      if (deadline !== undefined) BgTimer.clearTimeout(deadline)
    }
  },
}
export const mediaStore = new MediaStore(io, mediaId)

/** Only explicitly enqueued jobs are resumed; no enqueue is performed by this worker. */
export function startMediaDelivery() {
  const drain = () => {
    void mediaStore.drain().catch((e) => console.warn("AIOS_MEDIA_OUTBOX", String(e)))
  }
  drain()
  const timer = BgTimer.setInterval(drain, 10000)
  return () => {
    BgTimer.clearInterval(timer)
    mediaStore.stop()
  }
}

export async function readMediaChunk(owner: string, assetId: string, offset: number, length: number, validate?: (asset: MediaAsset) => void) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 49152)
    throw new Error("INVALID_RANGE")
  const asset = validate ? await mediaStore.get(assetId, owner) : (await mediaStore.list(owner)).find((a) => a.id === assetId)
  if (!asset || offset > asset.bytes) throw new Error("ASSET_NOT_FOUND")
  validate?.(asset)
  const count = Math.min(length, asset.bytes - offset)
  const base64 = count
    ? await fs.readAsStringAsync(asset.uri, {encoding: fs.EncodingType.Base64, position: offset, length: count})
    : ""
  validate?.(asset)
  return {base64, offset, totalBytes: asset.bytes, done: offset + count === asset.bytes, mimeType: asset.mime_type}
}
