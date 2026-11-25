import {PhoneVideoCoordinator, type VideoRecordingOpts} from "../../modules/engine/src/services/PhoneVideoCoordinatorCore"
import {PhoneStreamCoordinator, type StartUnmanagedOptions, type StatusSubscriber, type StreamStatusUpdate} from "../../modules/engine/src/services/PhoneStreamCoordinatorCore"
import type {MetaMediaController} from "../../../aios/adapters/meta/media-controller"
import {isMetaSelected} from "./meta-services"
import {mediaId, mediaStore} from "./media-native"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import {isX3Selected} from "./device-route"

const unsupported = () => Object.assign(new Error("UNSUPPORTED_OPERATION"), {code: "UNSUPPORTED_OPERATION"})
export class RoutedVideoCoordinator extends PhoneVideoCoordinator {
  media!: MetaMediaController
  override async startRecordingWithStatus(owner: string, opts: VideoRecordingOpts) {
    if (!isMetaSelected()) {
      if (isX3Selected()) throw unsupported()
      return super.startRecordingWithStatus(owner, opts)
    }
    if (opts.sound === false) throw unsupported()
    const recordingId = opts.recordingId ?? mediaId()
    await this.media.start(owner, recordingId, {kind: "recording", captureAudio: opts.captureAudio === true,
      width: opts.width, height: opts.height, fps: opts.fps})
    return {recordingId, captureAudio: opts.captureAudio === true, status: {type: "video_recording_status" as const, success: true as const,
      status: "recording_started" as const, requestId: recordingId, timestamp: Date.now()}}
  }
  override async stopRecordingWithStatus(owner: string, recordingId?: string, opts?: {uploadUrl?: string; uploadAuthToken?: string; cancel?: boolean}) {
    if (!isMetaSelected() && !this.media.owns(owner, recordingId)) return super.stopRecordingWithStatus(owner, recordingId, opts)
    if (!recordingId) throw new Error("INVALID_RECORDING_ID")
    if (opts?.uploadAuthToken) throw unsupported()
    const asset = await this.media.stop(owner, recordingId, opts?.cancel === true)
    if (asset && opts?.uploadUrl) { await mediaStore.enqueue(asset.id, opts.uploadUrl, owner); await mediaStore.drain() }
    return {type: "video_recording_status" as const, success: true as const, status: "recording_stopped" as const,
      requestId: recordingId, timestamp: Date.now(), data: {recording: false, asset}}
  }
  override async stopForApp(owner: string) {
    try { await this.media.cancel(owner) } finally { await super.stopForApp(owner) }
  }
  override getDiagnosticSnapshot() { return {...super.getDiagnosticSnapshot(), ...this.media.diagnostics()} }
}
export class RoutedStreamCoordinator extends PhoneStreamCoordinator {
  media!: MetaMediaController
  private metaObservers = new Set<StatusSubscriber>()
  private metaStatusSubscriber?: StatusSubscriber
  private metaStream?: {owner: string; id: string}
  private metaTimer?: ReturnType<typeof BgTimer.setInterval>
  override setStatusSubscriber(fn: StatusSubscriber) {
    this.metaStatusSubscriber = fn
    super.setStatusSubscriber(fn)
  }
  override subscribeStatus(fn: StatusSubscriber) {
    this.metaObservers.add(fn)
    const remove = super.subscribeStatus(fn)
    return () => { this.metaObservers.delete(fn); remove() }
  }
  private emitMeta(owner: string, update: StreamStatusUpdate) {
    const listeners = new Set([...this.metaObservers, ...(this.metaStatusSubscriber ? [this.metaStatusSubscriber] : [])])
    for (const fn of listeners) {
      try { fn(owner, update) }
      catch { /* Subscriber failure must not prevent terminal cleanup. */ }
    }
  }
  private report() {
    const current = this.metaStream
    if (!current) return
    const state = this.media.snapshot()
    // Native clears its session before the completion promise settles. An
    // idle snapshot cannot distinguish normal completion from failure.
    if (state.state === "idle" || (state.owner && state.owner !== current.owner) || (state.kind && state.kind !== "stream")) return
    this.emitMeta(current.owner, {streamId: current.id, source: "coordinator", status: state.state,
      data: {...state, ...(state.error ? {errorDetails: state.error} : {})}})
    if (["stopped", "failed", "cancelled"].includes(state.state) && this.metaStream === current) this.clearMeta()
  }
  private clearMeta() { if (this.metaTimer !== undefined) BgTimer.clearInterval(this.metaTimer); this.metaTimer = undefined; this.metaStream = undefined }
  override async startUnmanaged(owner: string, opts: StartUnmanagedOptions) {
    if (!isMetaSelected()) {
      if (isX3Selected()) throw unsupported()
      return super.startUnmanaged(owner, opts)
    }
    if (opts.sound === false || (opts.audio && Object.entries(opts.audio).some(([key, value]) => value !== undefined && !((key === "sampleRate" && value === 16000) || (key === "bitrate" && value === 64000))))) throw unsupported()
    const streamId = opts.streamId ?? mediaId()
    await this.media.start(owner, streamId, {kind: "stream", destination: opts.streamUrl, captureAudio: opts.captureAudio !== false,
      ...opts.video, authToken: opts.authToken})
    const current = {owner, id: streamId}
    this.metaStream = current
    this.metaTimer = BgTimer.setInterval(() => this.report(), 1000)
    this.report()
    const finish = (status: "stopped" | "failed", error?: unknown) => {
      if (this.metaStream !== current) return
      const failure = error && typeof error === "object" ? error as {message?: unknown; code?: unknown} : undefined
      const errorDetails = typeof failure?.message === "string" ? failure.message
        : typeof failure?.code === "string" ? failure.code : typeof error === "string" ? error : "推流失败"
      this.emitMeta(owner, {streamId, source: "coordinator", status, ...(status === "failed" ? {data: {errorDetails}} : {})})
      // A listener can start another operation; only clear the one just ended.
      if (this.metaStream === current) this.clearMeta()
    }
    void this.media.wait(owner, streamId).then(() => finish("stopped"), error => {
      const failure = error && typeof error === "object" ? error as {code?: unknown; message?: unknown} : undefined
      const cancelled = failure?.code === "CANCELLED" || (failure?.code === undefined && failure?.message === "CANCELLED")
      finish(cancelled ? "stopped" : "failed", error)
    })
    return {streamId, status: "streaming"}
  }
  override async stop(owner: string, streamId?: string) {
    if (!isMetaSelected() && !this.media.owns(owner, streamId)) return super.stop(owner, streamId)
    if (!this.media.owns(owner, streamId) && !streamId) return
    const current = this.metaStream
    try { await this.media.stop(owner, streamId) }
    finally {
      if (current && this.metaStream === current && current.owner === owner && (!streamId || current.id === streamId)) {
        this.report()
        if (this.metaStream === current) this.clearMeta()
      }
    }
  }
  override owns(id: string) { return this.metaStream?.id === id || super.owns(id) }
  override getDiagnosticSnapshot() { return {...super.getDiagnosticSnapshot(), ...this.media.diagnostics(), ...(this.metaStream ? {active: true, kind: "unmanaged", streamId: this.metaStream.id, ownerPackageName: this.metaStream.owner} : {})} }
}
