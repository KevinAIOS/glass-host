import {
  PhonePhotoCoordinator,
  type PhotoOpts,
  type PhotoTaken,
} from "../../modules/engine/src/services/PhonePhotoCoordinatorCore"
import {isMetaSelected, takeMetaPhoto, takeMetaPerceptionFrame, cancelMetaPhoto, metaDevice} from "./meta-services"
import {mediaId} from "./media-native"
import type {MediaStore} from "../../../aios/platform/media-store"
import type {PerceptionFrame} from "./perception/bus"
import {isX3Selected} from "./device-route"
import type {X3DeviceController} from "../../../aios/adapters/x3/device-controller"
import type {X3Photo} from "../../../aios/adapters/x3/photo"

export type X3PhotoProvider = Pick<X3DeviceController, "capture" | "look"> & {identity(): unknown}
type X3FrameLease = {photo: X3Photo; provider: X3PhotoProvider; token: unknown; retired: boolean;
  readers: Set<Promise<void>>; cleanup?: Promise<void>}
type X3PhotoWork = {owner: string; abort: AbortController; done: Promise<void>}
const x3Failure = (code: string) => Object.assign(new Error(code), {code})

type MetaPhoto = Awaited<ReturnType<typeof takeMetaPhoto>>
type SharedSnapshotSource = (owner: string, request: string, signal?: AbortSignal) => Promise<MetaPhoto | undefined>
type SharedSnapshotPorts = {
  now(): number
  current(): boolean
  capabilities(): Promise<{deviceId: string; connected: boolean; camera: boolean}>
  frame(): Promise<PerceptionFrame>
  store: Pick<MediaStore, "capture" | "remove">
  write(id: string, frame: PerceptionFrame): Promise<{uri: string; bytes: number}>
}

/** Save an owned copy of an already shared frame; never borrow the Bus's Native owner or asset. */
export async function saveSharedMetaSnapshot(ports: SharedSnapshotPorts, owner: string, request: string, signal?: AbortSignal): Promise<MetaPhoto> {
  const started = ports.now()
  const live = () => {if (signal?.aborted || !ports.current()) throw new Error("OPERATION_CANCELLED")}
  const capabilities = async (expected?: string) => {
    live()
    const caps = await ports.capabilities()
    live()
    if (!caps.deviceId || (expected !== undefined && caps.deviceId !== expected)) throw new Error("GLASSES_IDENTITY_CHANGED")
    if (!caps.connected) throw new Error("NOT_CONNECTED")
    if (!caps.camera) throw new Error("PERMISSION_DENIED")
    return caps
  }
  const fresh = (frame: PerceptionFrame, deviceId: string) => {
    const capturedAt = frame.captureLowerBoundMs
    if (frame.deviceId !== deviceId) throw new Error("GLASSES_IDENTITY_CHANGED")
    if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt) || ports.now() - capturedAt < 0 ||
        ports.now() - capturedAt > 1000 || !Number.isFinite(frame.monotonicMs) ||
        frame.monotonicMs < capturedAt || frame.monotonicMs > ports.now()) throw new Error("LOOK_STALE_FRAME")
    return capturedAt
  }
  const before = await capabilities()
  let captureLowerBoundMs: number | undefined
  const asset = await ports.store.capture(owner, request, async id => {
    live()
    const frame = await ports.frame()
    await capabilities(before.deviceId)
    captureLowerBoundMs = fresh(frame, before.deviceId)
    const width = frame.width, height = frame.height
    if (frame.mimeType !== "image/jpeg" || typeof width !== "number" || !Number.isSafeInteger(width) || width < 1 ||
        typeof height !== "number" || !Number.isSafeInteger(height) || height < 1) throw new Error("INVALID_CAPTURE")
    const file = await ports.write(id, frame)
    await capabilities(before.deviceId)
    fresh(frame, before.deviceId)
    return {...file, width, height, mime_type: "image/jpeg", source: "video_frame",
      device_id: before.deviceId, sdk_version: "1.0.0", elapsed_ms: ports.now() - started,
      frame_age_ms: ports.now() - captureLowerBoundMs}
  })
  try {
    await capabilities(before.deviceId)
    if (asset.device_id !== before.deviceId) throw new Error("GLASSES_IDENTITY_CHANGED")
    // Saving is durable: a slow commit does not erase a photo that was fresh
    // when selected/written. Report the actual age; live look keeps its own
    // Bus/Runtime freshness gate and never treats this saved copy as a new frame.
    // Idempotent replay did not read a new frame: it must not invent current provenance.
    return {...asset, ...(captureLowerBoundMs === undefined ? {} : {captureLowerBoundMs, frame_age_ms: ports.now() - captureLowerBoundMs})}
  } catch (error) {
    if (captureLowerBoundMs !== undefined) await ports.store.remove(asset.id, owner).catch(() => {})
    throw error
  }
}

export class RoutedPhotoCoordinator extends PhonePhotoCoordinator {
  private x3Provider?: X3PhotoProvider
  private x3ProviderGeneration = 0
  private x3Work = new Set<X3PhotoWork>()
  private x3Frames = new Map<string, X3FrameLease>()
  /** Register per session lifecycle; stop/loss must also call releaseX3Photos.
   * Global budget includes pending work and unread leases. Missing discard causes
   * bounded BUSY, never silent eviction of a file still owned by a consumer.
   */
  async setX3PhotoProvider(provider?: X3PhotoProvider) {
    const generation = ++this.x3ProviderGeneration
    this.x3Provider = undefined
    await this.releaseX3Photos()
    if (generation === this.x3ProviderGeneration) this.x3Provider = provider
  }
  async releaseX3Photos(owner?: string) {
    const pending = [...this.x3Work].filter(work => owner === undefined || work.owner === owner)
    for (const work of pending) work.abort.abort()
    await Promise.all(pending.map(work => work.done))
    const frames = [...this.x3Frames].filter(([,lease]) => owner === undefined || lease.photo.owner === owner)
    await Promise.all(frames.map(([id, lease]) => this.discardX3PerceptionFrame(id, lease.photo.owner)))
  }
  hasX3PerceptionFrame(id: string, owner?: string) {
    const lease = this.x3Frames.get(id)
    return !!lease && (owner === undefined || lease.photo.owner === owner)
  }
  private assertX3Lease(lease: X3FrameLease) {
    if (lease.retired || !isX3Selected() || this.x3Provider !== lease.provider ||
        !lease.token || lease.provider.identity() !== lease.token) throw x3Failure("OPERATION_CANCELLED")
  }
  /** Reader owns a pin until completion; cancellation retires then waits before unlinking. */
  async withX3PerceptionFile<T>(uri: string, owner: string, read: () => Promise<T>): Promise<T> {
    const lease = [...this.x3Frames.values()].find(entry => entry.photo.uri === uri && entry.photo.owner === owner)
    if (!lease) throw x3Failure("INVALID_CAPTURE")
    this.assertX3Lease(lease)
    let finish!: () => void
    const pin = new Promise<void>(resolve => {finish = resolve})
    lease.readers.add(pin)
    try {
      const value = await read()
      this.assertX3Lease(lease)
      return value
    } finally {lease.readers.delete(pin); finish()}
  }
  async discardX3PerceptionFrame(id: string, owner: string): Promise<void> {
    const lease = this.x3Frames.get(id)
    if (!lease || lease.photo.owner !== owner) throw x3Failure("INVALID_CAPTURE")
    lease.retired = true
    if (!lease.cleanup) lease.cleanup = (async () => {
      await Promise.all([...lease.readers])
      await lease.photo.release()
      if (this.x3Frames.get(id) === lease) this.x3Frames.delete(id)
    })().catch(error => {lease.cleanup = undefined; throw error})
    return lease.cleanup
  }
  private async runX3<T>(owner: string, signal: AbortSignal | undefined,
    work: (provider: X3PhotoProvider, signal: AbortSignal, token: unknown) => Promise<T>, cleanup?: () => Promise<void>): Promise<T> {
    const provider = this.x3Provider
    if (!provider) throw x3Failure("X3_PHOTO_NOT_CONNECTED")
    const token = provider.identity()
    if (!token) throw x3Failure("X3_PHOTO_NOT_CONNECTED")
    if (signal?.aborted) throw x3Failure("OPERATION_CANCELLED")
    if (this.x3Work.size + this.x3Frames.size >= 8 || [...this.x3Work].some(entry => entry.owner === owner) ||
        [...this.x3Frames.values()].some(entry => entry.photo.owner === owner)) throw x3Failure("CAMERA_BUSY")
    const abort = new AbortController(), onAbort = () => abort.abort()
    let finish!: () => void
    const item = {owner, abort, done: new Promise<void>(resolve => {finish = resolve})}
    this.x3Work.add(item);signal?.addEventListener("abort", onAbort, {once:true})
    try {
      const result = await work(provider, abort.signal, token)
      if (abort.signal.aborted || !isX3Selected() || this.x3Provider !== provider || provider.identity() !== token)
        throw x3Failure("OPERATION_CANCELLED")
      return result
    } catch (error) {await cleanup?.();throw error}
    finally {signal?.removeEventListener("abort",onAbort);this.x3Work.delete(item);finish()}
  }
  private async takeX3PerceptionFrame(owner: string, request: string, signal?: AbortSignal) {
    let frame: X3Photo | undefined
    return this.runX3(owner, signal, async (provider, abort, token) => {
      frame = await provider.look(owner, request, abort)
      if (abort.aborted || !isX3Selected() || this.x3Provider !== provider || provider.identity() !== token)
        throw x3Failure("OPERATION_CANCELLED")
      if (frame.owner !== owner || frame.request !== request || this.x3Frames.has(request)) throw x3Failure("INVALID_CAPTURE")
      this.x3Frames.set(request, {photo: frame, provider, token, retired:false, readers:new Set()})
      return {photoUrl:frame.uri,requestId:request,size:frame.bytes,width:frame.width,height:frame.height,
        frameAgeMs:frame.frame_age_ms,captureLowerBoundMs:frame.captureLowerBoundMs,deviceId:frame.device_id}
    }, async () => {
      if (frame) {
        if (this.x3Frames.get(request)?.photo === frame) await this.discardX3PerceptionFrame(request, owner)
        else await frame.release()
      }
    })
  }
  private async takeX3Photo(owner: string, opts: PhotoOpts & {signal?: AbortSignal}): Promise<PhotoTaken> {
    // Bridge v1 has one fixed capture profile, no upload, gallery or camera tuning contract.
    // The SDK always sends sound:true/saveToGallery:false. These retain device
    // defaults only: camera2 exposes no forced shutter sound or silence control.
    // No audible shutter is promised; explicit mute/gallery requests remain unsupported.
    const supported = new Set(["clientRequestId", "size", "mode", "transferMethod", "compress", "signal", "sound", "saveToGallery"])
    if (Object.entries(opts).some(([key,value]) => value !== undefined && !supported.has(key)) ||
        (opts.sound !== undefined && opts.sound !== true) ||
        (opts.saveToGallery !== undefined && opts.saveToGallery !== false) ||
        (opts.size !== undefined && opts.size !== "medium") ||
        (opts.mode !== undefined && opts.mode !== "photo") ||
        (opts.transferMethod !== undefined && opts.transferMethod !== "auto") ||
        (opts.compress !== undefined && opts.compress !== "none")) throw x3Failure("UNSUPPORTED_OPERATION")
    return this.runX3(owner, opts.signal, async (provider, abort) => {
      const asset = await provider.capture(owner, opts.clientRequestId ?? mediaId(), abort)
      return {photoUrl:asset.uri,mimeType:asset.mime_type,size:asset.bytes,requestId:asset.id,
        source:asset.source,width:asset.width,height:asset.height,elapsedMs:asset.elapsed_ms,
        frameAgeMs:asset.frame_age_ms,deviceId:asset.device_id,sdkVersion:asset.sdk_version}
    })
  }
  private sharedSnapshot?: SharedSnapshotSource
  setSharedSnapshotSource(source: SharedSnapshotSource) {this.sharedSnapshot = source}
  /** Source-only temporary JPEG; use the same Native camera and existing owner. */
  async takePerceptionFrame(owner: string, request: string, signal?: AbortSignal) {
    if (!isMetaSelected()) {
      if (isX3Selected()) return this.takeX3PerceptionFrame(owner, request, signal)
      const opts = {clientRequestId: request, size: "medium" as const, signal}
      return super.takePhoto(owner, opts)
    }
    const frame = await takeMetaPerceptionFrame(owner, request, signal)
    return {photoUrl: frame.uri, requestId: frame.id, size: frame.bytes, width: frame.width, height: frame.height,
      frameAgeMs: frame.frame_age_ms, captureLowerBoundMs: frame.captureLowerBoundMs, deviceId: frame.device_id}
  }
  async captureMeta(owner: string, request: string = mediaId(), hd = false, signal?: AbortSignal): Promise<MetaPhoto> {
    const shared = !hd ? await this.sharedSnapshot?.(owner, request, signal) : undefined
    return shared ?? takeMetaPhoto(owner, request, hd, signal)
  }
  override async takePhoto(owner: string, opts: PhotoOpts & {signal?: AbortSignal}): Promise<PhotoTaken> {
    if (!isMetaSelected()) {
      if (isX3Selected()) return this.takeX3Photo(owner, opts)
      return super.takePhoto(owner, opts)
    }
    if (
      (opts.size !== undefined && !["low", "medium", "high", "max", "small", "large", "full"].includes(opts.size)) ||
      (opts.mode !== undefined && !["photo", "text"].includes(opts.mode))
    )
      throw Object.assign(new Error("INVALID_ARGUMENT"), {code: "INVALID_ARGUMENT"})
    if (
      (opts.transferMethod !== undefined && opts.transferMethod !== "auto") ||
      (opts.compress !== undefined && opts.compress !== "none") ||
      opts.sound === false ||
      [
        opts.exposureTimeNs,
        opts.iso,
        opts.aeExposureDivisor,
        opts.isoCap,
        opts.noiseReduction,
        opts.edgeEnhancement,
        opts.zsl,
        opts.mfnr,
        opts.ispDigitalGain,
        opts.ispAnalogGain,
      ].some((v) => v !== undefined)
    )
      throw Object.assign(new Error("Requested camera option is not exposed by Meta DAT"), {
        code: "UNSUPPORTED_OPERATION",
      })
    const a = await this.captureMeta(
      owner,
      opts.clientRequestId,
      opts.size === "max" || opts.size === "full" || opts.mode === "text",
      opts.signal,
    )
    return {
      photoUrl: a.uri,
      mimeType: a.mime_type,
      size: a.bytes,
      requestId: a.id,
      ...{
        source: a.source,
        width: a.width,
        height: a.height,
        elapsedMs: a.elapsed_ms,
        frameAgeMs: a.frame_age_ms,
        captureLowerBoundMs: a.captureLowerBoundMs,
        deviceId: a.device_id,
        sdkVersion: a.sdk_version,
      },
    }
  }
  override async warmUpCamera(owner: string, opts: Parameters<PhonePhotoCoordinator["warmUpCamera"]>[1] & {signal?: AbortSignal; requestedFps?: number}) {
    if (!isMetaSelected()) {
      if (isX3Selected()) throw Object.assign(new Error("X3_WARMUP_UNSUPPORTED"), {code: "UNSUPPORTED_OPERATION"})
      return super.warmUpCamera(owner, opts)
    }
    if ([opts.exposureTimeNs, opts.zsl, opts.mfnr].some((v) => v !== undefined))
      throw Object.assign(new Error("UNSUPPORTED_OPERATION"), {code: "UNSUPPORTED_OPERATION"})
    await metaDevice.warmup(owner, opts.durationMs ?? 15000, opts.signal, opts.requestedFps)
  }
  override async cancelForApp(owner: string, onNativeReleased?: () => void) {
    if (isX3Selected()) {await this.releaseX3Photos(owner);onNativeReleased?.();return}
    const x3 = this.releaseX3Photos(owner)
    // Native Meta release starts before the other coordinator's asynchronous cleanup.
    const meta = cancelMetaPhoto(owner, onNativeReleased)
    const results = await Promise.allSettled([meta, super.cancelForApp(owner), x3])
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
    if (failed.length === 1) throw failed[0].reason
    if (failed.length > 1) throw new AggregateError(failed.map(result => result.reason), "PHOTO_OWNER_CANCEL_FAILED")
  }
}
