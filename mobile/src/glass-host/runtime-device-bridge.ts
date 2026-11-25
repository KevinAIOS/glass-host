import {AudioCaptureClock} from "./perception/audio-capture-clock"
import {x3Audio} from "./x3/audio"
import {isAiosPaused} from "./aios-run-state"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {PermissionsAndroid} from "react-native"
import type {ActivityAccepted, ActivitySource, ExperienceConfig} from "../../../aios/packages/runtime-client/src/index"
import {GLASS_LOOK_TIMING} from "../../../aios/packages/glass-contract/src/look-timing"
import {micStateCoordinator, phonePhotoCoordinator} from "./device-resources"
import * as fs from "expo-file-system/legacy"
import {cameraAllowed, isMetaSelected, metaDevice} from "./meta-services"
import {isX3Selected} from "./device-route"
import {requireMetaNative} from "./meta-native"
import {hostPlatform, x3Host} from "./platform"
import {mediaId} from "./media-native"
import {appDataSessions} from "./data-sessions"
import {HttpDataProvider} from "./data-provider"
import type {NativeRuntimeVoice} from "./runtime-voice-native"
import {RUNTIME_VOICE_MIC_OWNER} from "./runtime-voice-native"
import {RuntimePerception} from "./runtime-perception"
import {GuardianDeviceStreams} from "./guardian-device-stream"
import type {PerceptionBus, PerceptionFrame} from "./perception/bus"
import {perceptionHost} from "./perception/host"
import {VisualPreparation} from "./perception/visual-preparation"
import {isAssistantExperienceActivity} from "./assistant-experience"
import {AV_TAG} from "./perception/av-coordination"
import {VIDEO_FPS, type VideoFps} from "./perception/sampling"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import type {ConnectorCredentials, RuntimeWorkbenchController} from "./runtime-workbench"
// Public candidate: the production gateway (aios/gateway) is not part of this extract. This is an
// exact copy of its GlassCapabilities type at freeze d5a93a3 (changes/TREATMENTS.md, M7).
type GlassCapabilities = {
  deviceId: string
  name: string
  connected: boolean
  camera: boolean
  microphone: boolean
  speaker: boolean
  display: boolean
  simultaneousAudioVideo: boolean
  fullDuplex: boolean
  inputDeviceVerified: boolean
}

const PREFLIGHT = "aios.runtime.preflight"
const now = () => performance.now()
const wait = (ms: number) => new Promise<void>(resolve => BgTimer.setTimeout(resolve, ms))
const failure = (code: string) => Object.assign(new Error(code), {code})
/** After the Gateway drops this phone's login proof (4401), wait before asking for a new ticket. */
const REFUSED_RETRY_MS = 15_000
/**
 * The selected glasses' microphone is recording. Native capture already chose this input as
 * the glasses and checks the actual route; Android often reports the glasses' Bluetooth
 * microphone under the phone's model name, so the reported name is not compared here.
 */
const glassesRecording = (route: {state?: unknown; targetName?: unknown}, glasses?: string) =>
  route.state === "recording" && typeof route.targetName === "string" && !!route.targetName && (glasses === undefined || route.targetName === glasses)
const assertLive = (signal?: AbortSignal) => {if (signal?.aborted) throw failure("OPERATION_CANCELLED")}
/** The connector owns transport and capture leases, never the MiniApp or Agent lifecycles. */
export class RuntimeDeviceBridge {
  /** The Host-wide perception bus (see perception/host.ts): the Runtime, miniapps and the system perception agent all subscribe here. */
  readonly bus: PerceptionBus
  readonly perception: RuntimePerception
  readonly visualPreparation: VisualPreparation
  private suspended = false
  private isSuspended() {return this.suspended || isAiosPaused()}
  private started = false
  private credentials: ConnectorCredentials | null = null
  private awaitingAccountBinding = false
  private socket: WebSocket | null = null
  private epoch = 0
  private generation = 0
  private recoveringPerception?: number
  private perceptionSourceKnown = false
  private perceptionSourceEmpty = 0
  private perceptionSourceReconnectUsed = false
  /** State-only diagnostics: capability probes must never log SDK errors or device identities. */
  private cameraCapabilityState?: string
  private heartbeat?: ReturnType<typeof BgTimer.setInterval>
  private retry?: ReturnType<typeof BgTimer.setTimeout>
  private removers: Array<() => void> = []
  private requests = new Map<string, AbortController>()
  private voiceSuspended = false
  private preflights = new Map<string, ReturnType<typeof BgTimer.setTimeout>>()
  private captureBusy = false
  private captureAbort?: AbortController
  private cameraWatch?: AbortController
  private cameraRevision = 0
  private watchedActivities = new Set<string>()
  private guardianStreams?: GuardianDeviceStreams
  private guardianSessions = new Set<string>()
  /** Set while the device socket is open: the phone's signals go out on it. */
  private detachUplink?: () => void
  constructor(private controller: RuntimeWorkbenchController, private voice: NativeRuntimeVoice) {
    const host = perceptionHost(error => controller.reportError(error))
    this.bus = host.bus
    this.perception = new RuntimePerception({now, stream: session => this.streamForPerception(session), error: error => controller.reportError(error), bus: this.bus})
    this.visualPreparation = new VisualPreparation({
      bus: this.bus, now, capabilities: () => this.capabilities(),
      current: (scope, submitted) => controller.isVisualPreparationCurrent(scope, submitted),
      hasRealtimeExperience: scope => {
        const preparing = this.visualPreparation.getSnapshot()
        // Only this accepted instruction's formal conversion may finish its own handoff.
        const ownConversion = preparing?.submitted && preparing.scope.lock === scope.lock &&
          preparing.scope.generation === scope.generation
        return controller.hasRealtimeExperience(ownConversion ? scope.lock.sessionId : undefined)
      },
    })
  }
  private async streamForPerception(sessionId: string) {
    if (this.isSuspended()) throw failure("AIOS_PAUSED")
    const streams = this.guardianStreams, epoch = this.epoch
    if (!streams || !this.guardianSessions.has(sessionId)) return this.controller.streamFor(sessionId)
    try {
      const stream = await this.controller.streamFor(sessionId, () => streams.open(sessionId))
      console.info("AIOS_GUARDIAN_STREAM_TIMING", {phase: "resume_ready", sessionId, monotonicMs: now()})
      return stream
    }
    catch (error) {
      if (epoch !== this.epoch || streams !== this.guardianStreams) throw error
      // Same Runtime cursor/receiver; never duplicate delivery through a second
      // output path. Only a failed connection falls back to the existing socket.
      console.info("AIOS_GUARDIAN_STREAM_TIMING", {phase: "fallback", sessionId, monotonicMs: now()})
      return this.controller.streamFor(sessionId)
    }
  }
  start() {
    if (this.started) return () => this.close()
    this.started = true
    this.controller.setExperienceSourceFactory(config => this.source(config))
    this.removers.push(perceptionHost().attachDevice({capabilities: () => this.capabilities(), voiceActive: () => this.voice.isActive(),
      hfpReady: () => isX3Selected() ? x3Audio.verified() : glassesRecording(BluetoothSdk.getSelectedBluetoothAudio())}))
    this.removers.push(this.controller.subscribeConnector(value => this.connect(value)),
      this.controller.subscribeVisualInputs(input => {
        if (this.isSuspended()) return
        if (input.type === "observe") this.visualPreparation.observe(input.scope, input.text)
        else if (input.type === "submitted") this.visualPreparation.markSubmitted(input.scope)
        else this.visualPreparation.finish(input.scope)
      }),
      this.visualPreparation.subscribe(() => {
        const preparing = this.visualPreparation.getSnapshot()
        this.controller.setVisualPreparation(preparing)
        console.info("AIOS_VISUAL_PREPARATION", {kind: preparing?.kind ?? null, submitted: preparing?.submitted ?? false,
          hasFrame: !!preparing?.frame, elapsedMs: preparing ? Math.round(now() - preparing.startedAt) : null})
      }),
      hostPlatform.subscribe(() => {if (!this.isSuspended()) this.visualPreparation.reconcile(true)}),
      this.controller.subscribeActivityStarts(accepted => {void this.attachGranted(accepted, "start").catch(error => this.controller.reportError(error))}),
      this.controller.subscribe(() => {
        if (this.isSuspended()) return
        const snapshot = this.controller.getSnapshot()
        this.perception.reconcile(snapshot.activities)
        this.visualPreparation.reconcile()
        this.finishVisualPreparation()
        if (this.awaitingAccountBinding && snapshot.connection === "online" && this.credentials) {
          this.awaitingAccountBinding = false
          void this.open(this.epoch)
        }
      }))
    let pcmEvents = 0
    const captureClock = new AudioCaptureClock(now, () => BluetoothSdk.getAudioMonotonicTimeMs(), code => {
      console.warn("AIOS_REALITY_AUDIO_CAPTURE_CLOCK", JSON.stringify({code}))
      this.bus.audioDiscontinuity()
    }, detail => console.info("AIOS_REALITY_AUDIO_CLOCK_DIAGNOSTIC", JSON.stringify(detail)))
    const pcm = BluetoothSdk.addListener("mic_pcm", event => {
      if (this.isSuspended() || (isX3Selected() && !x3Audio.acceptsPcm(event))) return
      if (++pcmEvents % 500 === 1) console.info("AIOS_MIC_PCM", JSON.stringify({events: pcmEvents, rate: event.sampleRate, state: BluetoothSdk.getSelectedBluetoothAudio().state}))
      if (event.sampleRate !== 16000 || event.channels !== 1 || event.bitsPerSample !== 16) return
      const route = BluetoothSdk.getSelectedBluetoothAudio()
      if (!glassesRecording(route)) return
      const bytes = new Uint8Array(event.pcm)
      const captured = captureClock.map(event, bytes.length)
      if (captured) this.bus.pcm(bytes, captured.endMs, captured.metadata)
    })
    const speaking = BluetoothSdk.addListener("speaking_status", event => {if (!isX3Selected() && !this.isSuspended()) this.bus.speak(event.speaking)})
    this.removers.push(() => {pcm.remove(); captureClock.reset()}, () => speaking.remove())
    this.connect(this.controller.getConnectorCredentials())
    return () => this.close()
  }
  async capabilities(): Promise<GlassCapabilities> {
    if (isX3Selected()) {
      const platform = hostPlatform.getSnapshot(), native = x3Host.controller.snapshot()
      const connected = platform.device?.profile === "aios.device.rayneo-x3-pro" && platform.connection.state === "connected" && !!native && !!x3Host.controller.identity()
      const granted = platform.permissions.some(permission => permission.id === "aios.permission.camera" && permission.scope === "host" && permission.state === "granted")
      const audioVerified = x3Audio.verified()
      // X3 Camera2 + the explicitly bound HFP target can run concurrently.
      // Configuration permits starting the shared streams; actual PCM still
      // requires the verified route/generation in acceptsPcm above.
      const simultaneousAudioVideo = connected && granted && native?.capabilities.camera === true && x3Audio.configured()
      // Runtime frame identity is the authenticated native UUID, never the public BLE route ID.
      // Snapshot reads do not start capture, request permissions or probe unsupported audio.
      return {deviceId: native?.device.id ?? "", name: native?.device.name ?? "", connected,
        camera: connected && granted && native?.capabilities.camera === true,
        microphone: connected && audioVerified, speaker: connected && audioVerified, display: false, simultaneousAudioVideo,
        fullDuplex: false, inputDeviceVerified: audioVerified}
    }
    if (!isMetaSelected()) {
      const platform = hostPlatform.getSnapshot()
      return {deviceId: platform.device?.id ?? "", name: platform.device?.name ?? "",
        connected: platform.connection.state === "connected", camera: false, microphone: false,
        speaker: false, display: false, simultaneousAudioVideo: false, fullDuplex: false, inputDeviceVerified: false}
    }
    // The DAT snapshot's permission field is initially a cache. Probe the existing
    // Host grant and SDK permission without displaying a new consent prompt.
    let hostCameraGrant = false, sdkCameraPermission: boolean | null = null
    let permissionReason: string | undefined
    try {
      await cameraAllowed(); hostCameraGrant = true
      try {
        sdkCameraPermission = await requireMetaNative().checkCameraPermission()
        if (!sdkCameraPermission) permissionReason = "sdk_camera_denied"
      } catch {permissionReason = "sdk_camera_probe_failed"}
    } catch (error) {
      permissionReason = error && typeof error === "object" && "code" in error && error.code === "PERMISSION_DENIED"
        ? "host_camera_denied" : "host_camera_probe_failed"
    }
    const snapshot = await metaDevice.snapshot()
    const device = snapshot.devices.find(value => value.id === snapshot.selected)
    const route = BluetoothSdk.getSelectedBluetoothAudio()
    const verified = !!device && glassesRecording(route, device.name)
    // DAT 1.0.0 runs the HFP microphone and the camera stream together when HFP is configured
    // before the stream starts; the frame source keeps that order. Startup errors do not change device capability.
    const connected = device?.available === true
    const simultaneousAudioVideo = !!device
    const reasons: string[] = []
    if (permissionReason) reasons.push(permissionReason)
    if (!device) reasons.push("selected_device_missing")
    else {
      if (!connected) reasons.push("dat_device_unavailable")
    }
    const diagnostic = {hostCameraGrant, sdkCameraPermission, selected: !!device, connected, simultaneousAudioVideo, reasons}
    const state = JSON.stringify(diagnostic)
    if (state !== this.cameraCapabilityState) {
      this.cameraCapabilityState = state
      try {console.info("AIOS_CAMERA_CAPABILITY_STATE", diagnostic)} catch { /* Observation cannot affect capability checks. */ }
    }
    return {deviceId: device?.id ?? "", name: device?.name ?? "", connected,
      camera: hostCameraGrant && sdkCameraPermission === true && connected, microphone: !!device, speaker: !!device,
      display: false, simultaneousAudioVideo, fullDuplex: route.fullDuplexVerified === true, inputDeviceVerified: verified}
  }
  private async source(config: ExperienceConfig): Promise<ActivitySource> {
    const epoch = this.epoch
    const check = () => {if ((isX3Selected() && !x3Audio.configured()) || this.isSuspended() || epoch !== this.epoch) throw failure("OPERATION_CANCELLED")}
    check()
    if (config.input_kind !== "media" || !config.observation_policy) throw failure("该 Experience 不使用眼镜感知，请在 AIOS 原工作台启动。")
    const audio = config.observation_policy.audio?.source_enabled === true
    const video = config.observation_policy.visual?.source_enabled === true
    const caps = await this.capabilities()
    check()
    const active = Object.values(this.controller.getSnapshot().activities).filter(activity => activity && ["active", "starting"].includes(activity.status))
    if (!caps.simultaneousAudioVideo && ((audio && video) ||
        (video && (this.voice.isActive() || this.perception.wantsAudio() || micStateCoordinator.requirements().pcm || micStateCoordinator.requirements().lc3)) ||
        (audio && (this.captureBusy || active.some(activity => activity?.policy.visual?.source_enabled)))))
      throw failure("当前设备无法同时使用相机与麦克风，未停止已有收音。")
    if (!caps.connected) throw failure("请先连接所选眼镜。")
    if (video && !caps.camera) throw failure("请先在手机的眼镜相机页授予相机权限。")
    if (audio) {
      if (!(isX3Selected() ? x3Audio.configured() : caps.microphone)) throw failure("眼镜麦克风不可用。")
      const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
      check()
      if (!granted) {
        if (await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO) !== PermissionsAndroid.RESULTS.GRANTED)
          throw failure("需要麦克风权限才能启动此 Experience。")
      }
      check()
      const owner = `${PREFLIGHT}.${mediaId()}`
      micStateCoordinator.setOwnerRequirements(owner, {pcm: true, lc3: false})
      this.preflights.set(owner, BgTimer.setTimeout(() => this.releasePreflight(owner), 12_000))
      const hfpAt = now()
      try {
        await this.waitForInput(undefined, 15_000, epoch)
        check()
        // Seeing too: HFP is ready first, the camera stream starts after it when the Activity attaches.
        if (video) console.info(AV_TAG, JSON.stringify({step: "source_hfp_ready", slug: config.slug, waitedMs: Math.round(now() - hfpAt)}))
      } finally {
        // The source is attached immediately after acceptance; the temporary lease is bounded.
        const old = this.preflights.get(owner)
        if (old) {BgTimer.clearTimeout(old); this.preflights.set(owner, BgTimer.setTimeout(() => this.releasePreflight(owner), 3000))}
      }
    }
    check()
    return {kind: "glass_live", has_audio: audio, has_video: video, monotonic_origin_ms: now(), media_origin_ms: 0}
  }
  private releasePreflight(owner: string) {
    const timer = this.preflights.get(owner)
    if (timer) BgTimer.clearTimeout(timer)
    this.preflights.delete(owner)
    micStateCoordinator.setOwnerRequirements(owner, {pcm: false, lc3: false})
  }
  private async waitForInput(signal?: AbortSignal, timeoutMs = 15_000, epoch = this.epoch) {
    const deadline = now() + timeoutMs
    while (now() < deadline) {
      assertLive(signal)
      if ((isX3Selected() && !x3Audio.configured()) || this.isSuspended() || epoch !== this.epoch) throw failure("OPERATION_CANCELLED")
      const route = BluetoothSdk.getSelectedBluetoothAudio()
      if (isX3Selected() ? x3Audio.verified() : glassesRecording(route)) return
      await wait(100)
    }
    throw failure("眼镜输入路由尚未就绪，未使用手机麦克风。")
  }
  async look(signal?: AbortSignal, timeoutMs: number = GLASS_LOOK_TIMING.workMs) {
    const startedAt = now()
    if (this.isSuspended()) throw failure("AIOS_PAUSED")
    assertLive(signal)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure("LOOK_WORK_DEADLINE")
    if (this.captureBusy) throw failure("CAMERA_BUSY")
    this.captureBusy = true
    const epoch = this.epoch
    const abort = new AbortController()
    this.captureAbort = abort
    const forward = () => abort.abort()
    signal?.addEventListener("abort", forward, {once: true})
    const owner = `aios.runtime.look.${mediaId()}`
    let expired = false
    let rejectCancelled!: (error: unknown) => void
    const cancelled = new Promise<never>((_, reject) => {rejectCancelled = reject})
    const onAbort = () => rejectCancelled(failure(expired ? "LOOK_WORK_DEADLINE" : "OPERATION_CANCELLED"))
    abort.signal.addEventListener("abort", onAbort, {once: true})
    const workDeadline = BgTimer.setTimeout(() => {expired = true; abort.abort()}, timeoutMs)
    try {
      const caps = await Promise.race([this.capabilities(), cancelled])
      const preflightMs = now() - startedAt
      assertLive(abort.signal)
      if (this.isSuspended() || epoch !== this.epoch || !this.credentials) throw failure("OPERATION_CANCELLED")
      const x3 = isX3Selected()
      if (!isMetaSelected() && !x3) throw failure("GLASSES_IDENTITY_CHANGED")
      if (!caps.connected || !caps.camera) throw failure("眼镜相机未连接或未授权。")
      // Share the existing guardian capture when it already owns the X3 camera,
      // just as Meta does. A standalone X3 look keeps its one-shot provider.
      if (!x3 && !caps.simultaneousAudioVideo) throw failure("LOOK_AV_NOT_SUPPORTED")
      const work = x3 && !this.bus?.wantsVideo() ? this.x3Look(abort.signal, epoch, caps.deviceId, owner)
        : this.sharedLook(abort.signal, epoch, caps.deviceId, owner, x3)
      const image = await Promise.race([work, cancelled])
      const lookTiming = {...image.lookTiming, phone_total_ms: now() - startedAt, preflight_ms: preflightMs}
      try {console.info("AIOS_LOOK_TIMING", lookTiming)} catch { /* Diagnostics never delay or discard a frame. */ }
      return {...image, lookTiming}
    } catch (error) {
      if (expired) throw failure("LOOK_WORK_DEADLINE")
      throw error
    } finally {
      BgTimer.clearTimeout(workDeadline)
      abort.signal.removeEventListener("abort", onAbort)
      signal?.removeEventListener("abort", forward)
      if (this.captureAbort === abort) this.captureAbort = undefined
      // Meta releases only its temporary Bus demand; X3 work owns its late-file cleanup.
      // Audio owners stay intact on either path.
      this.captureBusy = false
    }
  }
  /** One-shot X3 uses the same outer deadline/busy gate; no Meta warmup/HFP or audio mutation.
   * Caller waits for BLE capture, pinned file read and unlink. Late work owns its finally
   * cleanup after the outer deadline returns. Request start is a conservative exposure
   * lower bound. Unlike a cached continuous-video frame, this photo must originate
   * after this look started and finish within the X3 session's 10 s capture bound.
   * Report its real age upper bound; never relabel receipt time as exposure time.
   */
  private async x3Look(signal: AbortSignal, epoch: number, deviceId: string, owner: string) {
    const requestedAt = now(), token = x3Host.controller.identity(), request = mediaId()
    const check = () => {
      assertLive(signal)
      if (this.isSuspended() || epoch !== this.epoch || !this.credentials) throw failure("OPERATION_CANCELLED")
      if (!isX3Selected() || !token || x3Host.controller.identity() !== token ||
          x3Host.controller.snapshot()?.device.id !== deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
    }
    check()
    let photo: Awaited<ReturnType<typeof phonePhotoCoordinator.takePerceptionFrame>> | undefined
    let stage = "capture"
    // One bounded diagnostic per failure, on the existing JS path: no network,
    // file write, retry or extra capture. Never include image bytes or file paths.
    try {
      photo = await phonePhotoCoordinator.takePerceptionFrame(owner, request, signal)
      stage = "capture_validation"
      check()
      const frameReadyAt = now()
      const extra = photo as typeof photo & {captureLowerBoundMs?: number; deviceId?: string}
      const capturedAt = extra.captureLowerBoundMs
      if (extra.deviceId !== deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
      const fresh = () => {
        if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt) ||
            capturedAt < requestedAt || now() - capturedAt < 0 ||
            now() - requestedAt > 10_000) throw failure("LOOK_STALE_FRAME")
      }
      fresh()
      stage = "file_read"
      const data = await phonePhotoCoordinator.withX3PerceptionFile(photo.photoUrl, owner,
        () => fs.readAsStringAsync(photo!.photoUrl, {encoding: fs.EncodingType.Base64}))
      check();fresh()
      stage = "postflight"
      const caps = await this.capabilities()
      check();fresh()
      if (caps.deviceId !== deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
      if (!caps.connected || !caps.camera) throw failure("眼镜相机未连接或未授权。")
      // Release before successful delivery. Keep failed cleanup in the coordinator for stop/retry.
      stage = "release"
      await phonePhotoCoordinator.discardX3PerceptionFrame(photo.requestId, owner)
      photo = undefined
      check();fresh()
      return {deviceId, mimeType: "image/jpeg" as const, data,
        capturedAt: Date.now() - (now() - capturedAt!), monotonicMs: capturedAt!, hearingPaused: false as const,
        lookTiming: {frame_wait_ms: frameReadyAt - requestedAt, postflight_ms: now() - frameReadyAt,
          frame_age_ms: now() - capturedAt!}}
    } catch (error) {
      const reason = error instanceof Error ? error.message : "UNKNOWN_ERROR"
      try {console.info("AIOS_X3_LOOK_FAILURE", {request_id: request, stage,
        elapsed_ms: now() - requestedAt,
        code: /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : "UNCLASSIFIED_ERROR"})} catch { /* Preserve the original failure. */ }
      throw error
    } finally {
      if (photo && phonePhotoCoordinator.hasX3PerceptionFrame(photo.requestId, owner))
        await phonePhotoCoordinator.discardX3PerceptionFrame(photo.requestId, owner)
    }
  }
  private sharedLook(signal: AbortSignal, epoch: number, deviceId: string, owner: string, x3 = false) {
    const subscribedAt = now()
    const x3Identity = x3 ? x3Host.controller.identity() : undefined
    // Preserve the existing X3 photo age bound, which includes BLE transfer;
    // Meta's continuous-video freshness policy stays at 1 second.
    const maxAgeMs = x3 ? 10_000 : 1000
    return new Promise<{deviceId: string; mimeType: PerceptionFrame["mimeType"]; data: string; capturedAt: number;
      monotonicMs: number; hearingPaused: false; frameDiff?: number;
      lookTiming: {frame_wait_ms: number; postflight_ms: number; frame_age_ms: number}}>((resolve, reject) => {
      let settled = false
      let unsubscribe: (() => void) | undefined
      const diagnostic = (event: "subscribed" | "success" | "failure") => {
        try {console.info("AIOS_D21_LOOK_SHARED", {event, elapsedMs: now() - subscribedAt})} catch { /* Observation cannot own cleanup. */ }
      }
      const cleanup = () => {unsubscribe?.(); signal.removeEventListener("abort", onAbort)}
      const fail = (error: unknown) => {if (settled) return; settled = true; cleanup(); diagnostic("failure"); reject(error)}
      const onAbort = () => fail(failure("OPERATION_CANCELLED"))
      const checkLive = () => {
        assertLive(signal)
        if (this.isSuspended() || epoch !== this.epoch || !this.credentials) throw failure("OPERATION_CANCELLED")
        if (x3 ? !isX3Selected() || !x3Identity || x3Host.controller.identity() !== x3Identity : !isMetaSelected())
          throw failure("GLASSES_IDENTITY_CHANGED")
      }
      signal.addEventListener("abort", onAbort, {once: true})
      try {
        checkLive()
        // Hold the existing Bus camera lease while the immediate request is in flight.
        // This is demand only: requestFrame owns delivery, not the periodic subscriber.
        unsubscribe = this.bus.subscribe({id: `${owner}.shared`, video: {
          temporary: true, rule: {interval_ms: 250, min_period_ms: 250}, frame: () => false,
        }})
        void this.bus.requestFrame({maxAgeMs, stage: "ready", signal}).then(frame => {
          if (settled) return
          const frameReadyAt = now()
          checkLive()
          const capturedAt = frame.captureLowerBoundMs
          if (frame.deviceId !== deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
          if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt) || now() - capturedAt < 0 || now() - capturedAt > maxAgeMs ||
            !Number.isFinite(frame.monotonicMs) || frame.monotonicMs < capturedAt || frame.monotonicMs > now()) throw failure("LOOK_STALE_FRAME")
          return this.capabilities().then(caps => {
            if (settled) return
            checkLive()
            if (caps.deviceId !== deviceId) throw failure("GLASSES_IDENTITY_CHANGED")
            if (!caps.connected || !caps.camera) throw failure("眼镜相机未连接或未授权。")
            if (!caps.simultaneousAudioVideo) throw failure("LOOK_AV_CAPABILITY_CHANGED")
            if (now() - capturedAt > maxAgeMs) throw failure("LOOK_STALE_FRAME")
            settled = true; cleanup()
            diagnostic("success")
            resolve({deviceId, mimeType: frame.mimeType, data: frame.data,
              capturedAt: Date.now() - (now() - capturedAt), monotonicMs: capturedAt,
              hearingPaused: false, ...(frame.frameDiff === undefined ? {} : {frameDiff: frame.frameDiff}),
              lookTiming: {frame_wait_ms: frameReadyAt - subscribedAt, postflight_ms: now() - frameReadyAt,
                frame_age_ms: now() - capturedAt}})
          })
        }).catch(fail)
        diagnostic("subscribed")
      } catch (error) {fail(error)}
    })
  }
  private connect(value: ConnectorCredentials | null) {
    if (value?.baseUrl !== this.credentials?.baseUrl || value?.token !== this.credentials?.token) {
      this.perceptionSourceKnown = false; this.perceptionSourceEmpty = 0; this.perceptionSourceReconnectUsed = false
    }
    this.teardown()
    this.credentials = value
    appDataSessions.configure(value ? new HttpDataProvider(value.baseUrl, value.token) : undefined)
    if (!value) {void this.voice.stop(); return}
    if (this.isSuspended()) return
    // The Gateway requires a verified phone account before issuing device tickets.
    // The connector credential is published before that binding completes.
    this.awaitingAccountBinding = this.controller.getSnapshot().connection !== "online"
    if (!this.awaitingAccountBinding) void this.open(this.epoch)
  }
  private retryOpen(epoch: number, delayMs: number) {
    if (this.isSuspended() || epoch !== this.epoch) return
    if (this.retry !== undefined) BgTimer.clearTimeout(this.retry)
    const timer = BgTimer.setTimeout(() => {
      if (this.retry !== timer) return
      this.retry = undefined
      void this.open(epoch)
    }, delayMs)
    this.retry = timer
  }
  private async open(epoch: number) {
    if (this.isSuspended() || !this.credentials || epoch !== this.epoch) return
    try {
      const {ticket} = await this.controller.gateway<{ticket: string}>("/v1/connector/stream-tickets", {kind: "device"})
      if (this.isSuspended() || epoch !== this.epoch || !this.credentials) return
      const url = this.credentials.baseUrl.replace(/^http/, "ws") + `/v1/connector/device/stream?ticket=${encodeURIComponent(ticket)}`
      const socket = new WebSocket(url)
      this.socket = socket
      socket.onmessage = event => {
        if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket) return
        try {void this.message(JSON.parse(String(event.data)), epoch).catch(error => this.controller.reportError(error))}
        catch {this.controller.reportError(failure("AIOS 设备消息格式无效。"))}
      }
      socket.onopen = () => {
        if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket) {socket.close(); return}
        if ((!isX3Selected() || x3Audio.configured()) && this.voiceSuspended && this.voice.isActive()) {
          micStateCoordinator.setOwnerRequirements(RUNTIME_VOICE_MIC_OWNER, {pcm: true, lc3: false})
          this.voice.resume()
        }
        this.voiceSuspended = false
        this.detachUplink?.()
        this.detachUplink = perceptionHost().attachUplink(message => {
          if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return false
          socket.send(JSON.stringify(message)); return true
        })
        void this.sendCapabilities(epoch)
        void this.recoverActivities(epoch)
        void this.recoverSystemPerception(epoch)
        this.cameraWatch?.abort()
        this.cameraWatch = new AbortController()
        void this.watchCamera(epoch, socket, this.cameraWatch)
        this.heartbeat = BgTimer.setInterval(() => {
          if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
          this.send({type: "heartbeat"})
          void this.sendCapabilities(epoch); void this.recoverActivities(epoch); void this.recoverSystemPerception(epoch)
        }, 10_000)
      }
      socket.onclose = (event: {code?: number} = {}) => {
        if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket) return
        // 4401: the Gateway dropped this phone's login proof. Usually that is a refreshed
        // account token (phone_account_changed) and a new ticket works; after a real logout
        // the ticket request fails on its own. Retry slowly instead of staying offline.
        const refused = event.code === 4401
        this.socket = null
        this.guardianStreams?.close(); this.guardianStreams = undefined; this.guardianSessions.clear()
        this.detachUplink?.(); this.detachUplink = undefined
        const reconnectEpoch = ++this.epoch
        this.bus.invalidateReadyFrames()
        this.generation = 0
        if (this.heartbeat !== undefined) BgTimer.clearInterval(this.heartbeat)
        this.heartbeat = undefined
        this.cameraWatch?.abort(); this.cameraWatch = undefined; this.watchedActivities.clear(); this.cameraRevision++
        this.captureAbort?.abort()
        this.voiceSuspended = this.voice.isActive()
        this.voice.pause()
        micStateCoordinator.setOwnerRequirements(RUNTIME_VOICE_MIC_OWNER, {pcm: false, lc3: false})
        for (const request of this.requests.values()) request.abort()
        this.requests.clear(); this.perception.close()
        this.retryOpen(reconnectEpoch, refused ? REFUSED_RETRY_MS : 2000)
      }
      socket.onerror = () => {if (epoch === this.epoch) socket.close()}
    } catch (error) {
      if (epoch !== this.epoch) return
      this.controller.reportError(error)
      this.retryOpen(epoch, 3000)
    }
  }
  private send(value: unknown) {if (!this.isSuspended() && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(value))}
  /**
   * Which Activities the phone may feed, and which get the glasses camera, is the Hub's Reality decision
   * (reality/camera.py): "recover" = attaching by itself (wear, reconnect, heartbeat), "start" = the user
   * just started or asked for it. Unknown or unreachable: nothing is attached (fail closed).
   */
  private async cameraGrants(activityIds: string[], trigger: "start" | "recover"): Promise<Map<string, {attach: boolean; camera: boolean; watched: boolean}>> {
    const grants = new Map<string, {attach: boolean; camera: boolean; watched: boolean}>()
    if (this.isSuspended() || !activityIds.length) return grants
    const epoch = this.epoch, revision = this.cameraRevision
    try {
      const reply = await perceptionHost().experiences.request<{activities?: Record<string, {attach?: unknown; camera?: unknown; reason?: unknown}>}>(
        "/api/v1/phone/perception/camera", "POST", {trigger, activity_ids: activityIds.slice(0, 32)})
      if (this.isSuspended() || epoch !== this.epoch || revision !== this.cameraRevision) return grants
      for (const [id, value] of Object.entries(reply.activities ?? {}))
        // The camera watch only owns live-glasses Activities. Conversation and system sources
        // use their existing attachment paths and are absent from that authoritative snapshot.
        grants.set(id, {attach: value?.attach === true, camera: value?.attach === true && value?.camera === true,
          watched: value?.reason !== "system_perception" && value?.reason !== "no_media"})
    } catch (error) {this.controller.reportError(error)}
    return grants
  }
  /** Hold the existing authorized camera query open. Hub grant changes wake it immediately,
   * so newly started Activities do not wait for the device heartbeat or a Workbench refresh. */
  private async watchCamera(epoch: number, socket: WebSocket, abort: AbortController) {
    let cursor = 0
    const current = () => !this.isSuspended() && !abort.signal.aborted && epoch === this.epoch && this.socket === socket && socket.readyState === WebSocket.OPEN
    const pause = (ms: number) => new Promise<void>(resolve => {
      const finish = () => {BgTimer.clearTimeout(timer); abort.signal.removeEventListener("abort", finish); resolve()}
      const timer = BgTimer.setTimeout(finish, ms)
      abort.signal.addEventListener("abort", finish, {once: true})
      if (abort.signal.aborted) finish()
    })
    while (current()) {
      try {
        const reply = await perceptionHost().experiences.request<{cursor: number; activities: Record<string, {attach?: unknown; camera?: unknown}>; accepted: ActivityAccepted[]}>(
          "/api/v1/phone/perception/camera", "POST", {trigger: "recover", activity_ids: [], watch: true, after: cursor, wait_ms: 8000}, abort.signal, 12_000)
        if (!current()) return
        if (!Number.isSafeInteger(reply.cursor) || reply.cursor < 0 || !reply.activities || typeof reply.activities !== "object" || Array.isArray(reply.activities) || !Array.isArray(reply.accepted))
          throw failure("INVALID_CAMERA_AUTHORIZATION")
        // A Hub restart resets its in-memory cursor. This single serialized request is still
        // protected by the phone account and socket epoch; its full snapshot replaces old grants.
        const advanced = reply.cursor !== cursor
        cursor = reply.cursor; this.cameraRevision++
        const retained = new Set<string>()
        this.guardianSessions = new Set(reply.accepted.filter(accepted =>
          accepted.activity?.experience_mode === "guardian" && reply.activities[accepted.activity.activity_id]?.attach === true &&
          ["active", "starting"].includes(accepted.activity.status)).map(accepted => accepted.activity.session_id))
        for (const accepted of reply.accepted) {
          const id = accepted.activity?.activity_id
          const grant = id ? reply.activities[id] : undefined
          if (!id || grant?.attach !== true || !["active", "starting"].includes(accepted.activity.status)) continue
          retained.add(id); this.watchedActivities.add(id)
          // Do not hold the next notification behind an in-flight source reattachment.
          void this.perception.attach(accepted, {camera: grant.camera === true}).then(() => {
            if (current()) this.finishVisualPreparation(accepted, grant.camera === true)
          }).catch(error => {if (current()) this.controller.reportError(error)})
        }
        for (const id of this.watchedActivities) if (!retained.has(id)) {this.perception.detach(id); this.watchedActivities.delete(id)}
        // A legacy/malformed server returning immediately at the same cursor must not spin.
        if (!advanced) await pause(200)
      } catch (error) {
        if (!current()) return
        this.controller.reportError(error)
        await pause(1000)
      }
    }
  }
  private async attachGranted(accepted: ActivityAccepted, trigger: "start" | "recover") {
    if (this.isSuspended()) return false
    const id = accepted.activity?.activity_id
    if (!id) return false
    const epoch = this.epoch, revision = this.cameraRevision
    const grant = (await this.cameraGrants([id], trigger)).get(id)
    console.info("AIOS_CAMERA_GRANT", JSON.stringify({activity: id, trigger, attach: grant?.attach === true, camera: grant?.camera === true}))
    if (this.isSuspended() || epoch !== this.epoch || revision !== this.cameraRevision || !grant?.attach) return false
    if (grant.watched) this.watchedActivities.add(id)
    await this.perception.attach(accepted, {camera: grant.camera})
    if (this.isSuspended() || epoch !== this.epoch) return false
    this.finishVisualPreparation(accepted, grant.camera)
    return true
  }
  private finishVisualPreparation(accepted?: ActivityAccepted, camera = true) {
    const preparing = this.visualPreparation.getSnapshot()
    if (!preparing?.submitted || preparing.kind !== "watch" || !camera) return
    const activity = this.controller.getSnapshot().activities[preparing.scope.lock.sessionId]
    // The UI's authoritative Activity and the real camera subscriber must both be ready.
    // The same-ID observation change may reach the Workbench after camera authorization.
    if (activity && preparing.scope.lock.activityId === activity.activity_id &&
        (!accepted || (accepted.activity.activity_id === activity.activity_id && accepted.source.source_id === activity.source_id)) &&
        isAssistantExperienceActivity(activity) && activity.policy.visual?.source_enabled === true &&
        this.perception.hasVisualSource(activity.activity_id, activity.source_id) &&
        this.bus.has(`runtime:${activity.activity_id}`))
      this.visualPreparation.finish(preparing.scope)
  }
  private async recoverActivities(epoch: number) {
    if (this.isSuspended() || epoch !== this.epoch) return
    const waiting = Object.values(this.controller.getSnapshot().activities).filter(activity =>
      !!activity && ["active", "starting"].includes(activity.status) && !this.perception.has(activity.activity_id))
    if (!waiting.length) return
    const revision = this.cameraRevision
    const grants = await this.cameraGrants(waiting.map(activity => activity!.activity_id), "recover")
    if (epoch !== this.epoch || revision !== this.cameraRevision) return
    for (const activity of waiting) {
      if (this.isSuspended() || epoch !== this.epoch || revision !== this.cameraRevision) return
      const grant = grants.get(activity!.activity_id)
      if (!grant?.attach) continue
      try {
        const stream = await this.controller.streamFor(activity!.session_id)
        const snapshot = await stream.snapshot()
        if (epoch !== this.epoch || revision !== this.cameraRevision) return
        if (snapshot.activity && snapshot.source) {
          if (snapshot.activity.activity_id !== activity!.activity_id || snapshot.activity.session_id !== activity!.session_id ||
            snapshot.activity.source_id !== activity!.source_id || snapshot.source.source_id !== snapshot.activity.source_id) continue
          if (grant.watched) this.watchedActivities.add(snapshot.activity.activity_id)
          await this.perception.attach({type: "agent.activity.accepted", activity: snapshot.activity, source: snapshot.source}, {camera: grant.camera})
          if (this.isSuspended() || epoch !== this.epoch) return
          this.finishVisualPreparation({type: "agent.activity.accepted", activity: snapshot.activity, source: snapshot.source}, grant.camera)
        }
      } catch (error) {if (epoch === this.epoch) this.controller.reportError(error)}
    }
  }
  /** Attach the owner-scoped system perception Activity to the ordinary media bus. */
  private async recoverSystemPerception(epoch: number) {
    const socket = this.socket
    const current = () => !this.isSuspended() && !!socket && socket.readyState === WebSocket.OPEN && this.socket === socket && epoch === this.epoch && !!this.credentials
    if (!current() || this.recoveringPerception === epoch) return
    this.recoveringPerception = epoch
    try {
      const host = perceptionHost().experiences
      const lease = await host.backend.source()
      if (!current()) return
      if (lease === null) {
        this.perceptionSourceEmpty++
        // The Gateway can retire a lease while keeping its socket open. A heartbeat cannot
        // recreate that lease: use the existing authenticated reconnect, once per loss episode.
        // A never-proven source gets a second probe for the initial registration race.
        if (!this.perceptionSourceReconnectUsed && (this.perceptionSourceKnown || this.perceptionSourceEmpty >= 2)) {
          this.perceptionSourceReconnectUsed = true
          try {console.info("AIOS_PERCEPTION_SOURCE_RECOVERY", {reason: this.perceptionSourceKnown ? "previous_source_lost" : "initial_source_missing",
            consecutiveEmpty: this.perceptionSourceEmpty})} catch { /* Observation cannot own recovery. */ }
          socket!.close()
        }
        return
      }
      if (!lease) return
      this.perceptionSourceKnown = true; this.perceptionSourceEmpty = 0; this.perceptionSourceReconnectUsed = false
      const accepted = await host.request<{needed: boolean; session_id?: string; activity?: ActivityAccepted["activity"]; source?: ActivityAccepted["source"]}>(
        "/api/v1/phone/perception/start", "POST", {lease_id: lease.lease_id},
      )
      if (!current() || host.backend.currentSource()?.lease_id !== lease.lease_id || !accepted.needed || !accepted.activity || !accepted.source) return
      if (!this.perception.has(accepted.activity.activity_id))
        await this.perception.attach({type: "agent.activity.accepted", activity: accepted.activity, source: accepted.source})
    } catch (error) {
      if (current()) {
        this.perceptionSourceEmpty = 0
        this.controller.reportError(error)
      }
    }
    finally {if (this.recoveringPerception === epoch) this.recoveringPerception = undefined}
  }
  private async sendCapabilities(epoch: number) {
    try {const capabilities = await this.capabilities(); if (epoch === this.epoch) this.send({type: "capabilities", capabilities})}
    catch (error) {if (epoch === this.epoch) this.controller.reportError(error)}
  }
  private async message(message: Record<string, unknown>, epoch: number) {
    if (this.isSuspended() || epoch !== this.epoch) return
    if (message.type === "connected" && typeof message.generation === "number") {
      this.generation = message.generation
      this.guardianStreams?.close(); this.guardianStreams = undefined
      const socket = this.socket
      if (message.guardianStream === true && socket) this.guardianStreams = new GuardianDeviceStreams(value => {
        if (this.isSuspended() || epoch !== this.epoch || this.socket !== socket || socket.readyState !== WebSocket.OPEN)
          throw failure("DEVICE_CHANNEL_CLOSED")
        socket.send(JSON.stringify(value))
      }, (phase, sessionId, streamId) => console.info("AIOS_GUARDIAN_STREAM_TIMING", {phase, sessionId, streamId, monotonicMs: now()}),
      {set: (callback, delay) => BgTimer.setTimeout(callback, delay), clear: handle => BgTimer.clearTimeout(handle as number)})
      return
    }
    if (this.guardianStreams?.receive(message)) return
    if (message.type === "cancel" && typeof message.requestId === "string") {this.requests.get(message.requestId)?.abort(); return}
    if (message.type !== "request" || typeof message.requestId !== "string" || message.generation !== this.generation) return
    const requestId = message.requestId
    if (this.requests.has(requestId) || this.requests.size >= 8) {this.send({type: "result", requestId, error: "DEVICE_BACKPRESSURE"}); return}
    const abort = new AbortController()
    this.requests.set(requestId, abort)
    try {
      let value: unknown
      if (message.operation === "look") {
        const payload = message.payload as {timeout_ms?: unknown} | undefined
        if (payload?.timeout_ms !== undefined && (typeof payload.timeout_ms !== "number" || !Number.isFinite(payload.timeout_ms) || payload.timeout_ms <= 0))
          throw failure("INVALID_LOOK_DEADLINE")
        value = await this.look(abort.signal, payload?.timeout_ms as number | undefined)
      }
      else if (message.operation === "perception_boost") {
        // The system perception agent asks to look closer for a short while; the target is one of its own attached Activities.
        const payload = message.payload as {activity_id?: unknown; fps?: unknown; duration_ms?: unknown} | undefined
        const fps = Number(payload?.fps), duration = Number(payload?.duration_ms)
        if (typeof payload?.activity_id !== "string" || !VIDEO_FPS.includes(fps as VideoFps) || !Number.isInteger(duration) || duration < 1000 || duration > 30_000)
          throw failure("INVALID_BOOST")
        if (!this.bus.boost(`runtime:${payload.activity_id}`, {intervalMs: Math.round(1000 / fps), durationMs: duration})) throw failure("ACTIVITY_NOT_ATTACHED")
        value = {boosted: true, activity_id: payload.activity_id, fps, until_monotonic_ms: now() + duration}
      } else if (message.operation === "activity_started") {
        const payload = message.payload as ActivityAccepted
        if (!payload?.activity?.activity_id || !payload.source?.source_id) throw failure("INVALID_ACTIVITY")
        const attached = await this.attachGranted({...payload, type: "agent.activity.accepted"}, "start")
        await this.controller.refresh()
        value = {attached, activity_id: payload.activity.activity_id}
      } else throw failure("UNSUPPORTED_OPERATION")
      assertLive(abort.signal)
      if (epoch === this.epoch) this.send({type: "result", requestId, value})
    } catch (error) {
      if (message.operation === "look" && isX3Selected()) {
        const reason = error instanceof Error ? error.message : "UNKNOWN_ERROR"
        try {console.info("AIOS_X3_LOOK_REQUEST_FAILED", {request_id: requestId,
          code: /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : "UNCLASSIFIED_ERROR"})} catch { /* Do not affect result delivery. */ }
      }
      if (epoch === this.epoch) this.send({type: "result", requestId, error: error instanceof Error ? error.message : String(error)})
    } finally {this.requests.delete(requestId)}
  }
  private teardown() {
    this.epoch++
    this.guardianStreams?.close(); this.guardianStreams = undefined; this.guardianSessions.clear()
    this.bus.invalidateReadyFrames()
    this.visualPreparation.close()
    this.awaitingAccountBinding = false
    this.generation = 0
    this.voiceSuspended = this.voice.isActive()
    this.voice.pause()
    micStateCoordinator.setOwnerRequirements(RUNTIME_VOICE_MIC_OWNER, {pcm: false, lc3: false})
    if (this.retry !== undefined) BgTimer.clearTimeout(this.retry)
    this.retry = undefined
    if (this.heartbeat !== undefined) BgTimer.clearInterval(this.heartbeat)
    this.heartbeat = undefined
    this.cameraWatch?.abort(); this.cameraWatch = undefined; this.watchedActivities.clear(); this.cameraRevision++
    this.detachUplink?.(); this.detachUplink = undefined
    this.socket?.close(); this.socket = null
    for (const request of this.requests.values()) request.abort()
    this.requests.clear(); this.captureAbort?.abort(); this.perception.close()
    BluetoothSdk.resetRuntimeFrameComparison()
    for (const owner of [...this.preflights.keys()]) this.releasePreflight(owner)
  }
  /** Local pause never waits for Hub, socket closure, or device acknowledgements.
   * Epoch invalidation prevents in-flight permission/ticket/grant work from restarting capture.
   * The owner must separately stop miniapps and voice; this bridge owns only its leases.
   */
  setSuspended(suspended: boolean) {
    if (this.suspended === suspended) return
    this.suspended = suspended
    if (suspended) this.teardown()
    else if (this.started) this.connect(this.controller.getConnectorCredentials())
  }
  close() {
    this.started = false
    this.credentials = null; this.teardown()
    for (const remove of this.removers.splice(0)) remove()
    appDataSessions.configure(undefined)
    void this.voice.stop()
  }
}
