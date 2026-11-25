import {FrameNotificationGate} from "./frame-notification"
import {metaNative} from "../meta-native"
import {realityTiming} from "../diagnostics/reality-timing"
import {realityTimingAccount} from "../diagnostics/reality-timing-account"
/**
 * The Host-wide perception singleton: one bus, one frame source, one signal
 * hub, one subscription backend, one miniapp adapter.
 *
 * `runtime-device-bridge.ts` attaches the selected glasses (capabilities, voice
 * state, capture lease) and feeds PCM / speech into the bus; `miniapps.ts`
 * hands the adapter to the engine. Everything device-specific is wired here so
 * the modules above stay testable without React Native.
 *
 * Subscription decisions come from the authenticated Reality Runtime. The local
 * reporter keeps diagnostics; the device channel carries the actual signals.
 */
import {onSessionChange} from "../data/account"
import {subscribeHubSource} from "../data/source"
import {observePhoneTraceContext} from "../runtime-phone-traces"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import * as Battery from "expo-battery"
import * as fs from "expo-file-system/legacy"
import {Platform} from "react-native"
import {isGlassesConnected} from "../../../modules/engine/src/services/GlassesReadiness"
import localMiniappRuntime from "../../../modules/engine/src/services/LocalMiniappRuntime"
import {listPhoneCalendarEvents, PhoneCalendarError} from "../../../modules/engine/src/services/PhoneCalendarService"
import {useGlassesStore} from "../../../modules/engine/src/stores/glasses"
import {BgTimer} from "../../../modules/engine/src/utils/timers"
import {storage} from "../../../modules/engine/src/utils/storage/storage"
import {engine} from "@mentra/engine"
import {appPermissionPolicy, currentPermissionManifest} from "../app-permissions-native"
import {metaMedia, micStateCoordinator, phonePhotoCoordinator} from "../device-resources"
import {mediaId, mediaStore} from "../media-native"
import {isMetaSelected, withMetaPerceptionFile, discardMetaPerceptionFrame} from "../meta-services"
import {isMetaTransientFrameId} from "../meta-transient-frames"
import {isX3Selected} from "../device-route"
import {x3Audio} from "../x3/audio"
import {saveSharedMetaSnapshot} from "../routed-photo-coordinator"
import {hostPlatform} from "../platform"
import {nativeGranted} from "../native-apps"
import {avCoordination} from "./av-coordination"
import {PerceptionBus} from "./bus"
import {Layer2Controller, type Layer2Native} from "./layer2"
import {PhoneRealtimeController} from "./realtime-phone"
import type {ReleasableLayer2Native} from "./layer2-native-lease"
import {PerceptionMiniappAdapter} from "./miniapp-adapter"
import {PhoneExperienceHost} from "./native-experiences"
import {SignalHub} from "./signals/hub"
import {onPhoneState} from "./signals/native"
import {localTimeOf, startSignalProviders} from "./signals/providers"
import {MemorySignalReporter, type SignalReporter, SignalUplink, SocketSignalReporter, type SignalsMessage} from "./signals/reporter"
import {GlassFrameSource} from "./sources"

const PERCEPTION_MIC_OWNER = "aios.runtime.perception"
const PERCEPTION_CAMERA_OWNER = "aios.perception.bus"
const failure = (code: string) => Object.assign(new Error(code), {code})
const now = () => performance.now()
/** The Android ranker in the bluetooth-sdk module; null elsewhere (iOS is a later step). */
function layer2Native(): ReleasableLayer2Native | null {
  const sdk = BluetoothSdk as unknown as Partial<{
    layer2Release(): Promise<void>
    layer2Status(): Promise<{available: boolean; reason?: string; version?: string; tiers?: Record<string, number>}>
    layer2SetConditions(json: string): Promise<unknown>
    layer2StageFile(uri: string): Promise<number>
    layer2Score(stageId: number): Promise<Array<{key: string; raw: number; z: number}>>
  }>
  if (Platform.OS !== "android" || typeof sdk.layer2Status !== "function" || typeof sdk.layer2SetConditions !== "function" ||
    typeof sdk.layer2StageFile !== "function" || typeof sdk.layer2Score !== "function") return null
  return {
    status: () => sdk.layer2Status!(),
    setConditions: conditions => sdk.layer2SetConditions!(JSON.stringify(conditions)),
    stageFile: uri => {
      if (uri.startsWith(`${fs.cacheDirectory}aios-x3-look/`))
        return phonePhotoCoordinator.withX3PerceptionFile(uri, PERCEPTION_CAMERA_OWNER, () => sdk.layer2StageFile!(uri))
      if (!uri.startsWith(`${fs.documentDirectory}aios-media/assets/`)) return Promise.reject(failure("INVALID_CAPTURE"))
      return withMetaPerceptionFile(uri, () => sdk.layer2StageFile!(uri))
    },
    score: id => sdk.layer2Score!(id),
    release: async () => {await sdk.layer2Release?.()},
  }
}
/** photo_ref → captured file, per owner, for 24 h (code Experience intent photos), kept in MMKV across restarts. */
const codePhotos = {
  set: (ref: string, value: {owner: string; url: string; expires: number}) => {storage.save(`aios.code.photo.v1:${ref}`, value)},
  get: (ref: string) => {const result = storage.load<{owner: string; url: string; expires: number}>(`aios.code.photo.v1:${ref}`); return result.is_ok() ? result.value : undefined},
}
const timers = {setTimeout: (fn: () => void, ms: number) => BgTimer.setTimeout(fn, ms) as unknown, clearTimeout: (id: unknown) => BgTimer.clearTimeout(id as number)}

export interface PerceptionDevice {
  capabilities(): Promise<{deviceId: string; connected: boolean; camera: boolean; simultaneousAudioVideo: boolean}>
  voiceActive(): boolean
  /** The selected glasses' HFP microphone route is recording (the camera stream starts after it). */
  hfpReady?(): boolean
}

export class PerceptionHost {
  readonly hub = new SignalHub(now)
  readonly reporter = new MemorySignalReporter()
  readonly uplink: SignalUplink
  readonly experiences: PhoneExperienceHost
  readonly backend: PhoneExperienceHost["backend"]
  readonly frames: GlassFrameSource
  readonly bus: PerceptionBus
  readonly miniapps: PerceptionMiniappAdapter
  readonly layer2: PhoneRealtimeController
  private device: PerceptionDevice | null = null
  private stopProviders?: () => void
  private stopNodeBindings?: () => void
  private started = false
  private metaBattery: number | null = null
  constructor(private readonly report: (error: unknown) => void) {
    this.uplink = new SignalUplink(this.hub, this.reporter, timers)
    this.experiences = new PhoneExperienceHost(owner => this.miniapps?.unregistered(owner), report, {
      // Intent photos for code Experiences (契约 §4.3 camera): same coordinator as every other photo.
      cameraAvailable: async () => {const caps = await this.device?.capabilities(); return !!caps?.connected && !!caps.camera},
      takePhoto: async (owner, request) => {
        const photo = await phonePhotoCoordinator.takePhoto(owner, {clientRequestId: mediaId(), size: request.max_side && request.max_side <= 640 ? "small" : "medium", signal: request.signal})
        const extra = photo as typeof photo & {width?: number; height?: number}
        const ref = `pho_${photo.requestId}`
        codePhotos.set(ref, {owner, url: photo.photoUrl, expires: Date.now() + 24 * 3600_000})
        return {photo_ref: ref, ...(extra.width ? {width: extra.width} : {}), ...(extra.height ? {height: extra.height} : {})}
      },
      releasePhoto: owner => phonePhotoCoordinator.cancelForApp(owner),
      readPhoto: async (owner, ref) => {
        const entry = codePhotos.get(ref)
        if (!entry || entry.owner !== owner || entry.expires < Date.now() || !entry.url.startsWith(`${fs.documentDirectory}aios-media/assets/`)) throw failure("IMAGE_REF_EXPIRED")
        return {base64: await fs.readAsStringAsync(entry.url, {encoding: fs.EncodingType.Base64}), mime: "image/jpeg"}
      },
    })
    this.backend = this.experiences.backend
    this.frames = new GlassFrameSource({
      now, owner: PERCEPTION_CAMERA_OWNER, isMeta: () => isMetaSelected(),
      capabilities: async () => {
        const caps = await this.device?.capabilities()
        return caps ? {connected: caps.connected, camera: caps.camera, simultaneousAudioVideo: caps.simultaneousAudioVideo, deviceId: caps.deviceId}
          : {connected: false, camera: false, simultaneousAudioVideo: false, deviceId: ""}
      },
      conflict: () => {
        const other = micStateCoordinator.requirements()
        return this.device?.voiceActive() || other.pcm || other.lc3 ? "其他应用正在使用眼镜麦克风，请先在手机中停止该收音。" : null
      },
      // Seeing and hearing at once (Meta DAT): HFP must be ready before the stream starts.
      hfp: () => {
        const other = micStateCoordinator.requirements()
        const voice = !!this.device?.voiceActive()
        return {wanted: voice || other.pcm, ready: this.device?.hfpReady?.() ?? false}
      },
      av: avCoordination,
      sleep: ms => new Promise<void>(resolve => BgTimer.setTimeout(resolve, ms)),
      warmup: (owner, durationMs, signal, requestedFps) => phonePhotoCoordinator.warmUpCamera(owner, {durationMs, signal, requestedFps}),
      takePhoto: async (owner, requestId, signal) => {
        const photo = await phonePhotoCoordinator.takePerceptionFrame(owner, requestId, signal)
        const extra = photo as typeof photo & {frameAgeMs?: number; captureLowerBoundMs?: number; deviceId?: string; width?: number; height?: number}
        return {requestId: photo.requestId, photoUrl: photo.photoUrl, size: photo.size, width: extra.width, height: extra.height, frameAgeMs: extra.frameAgeMs, captureLowerBoundMs: extra.captureLowerBoundMs, deviceId: extra.deviceId}
      },
      release: owner => phonePhotoCoordinator.cancelForApp(owner),
      readBase64: url => {
        if (url.startsWith(`${fs.cacheDirectory}aios-x3-look/`))
          return phonePhotoCoordinator.withX3PerceptionFile(url, PERCEPTION_CAMERA_OWNER, () => fs.readAsStringAsync(url, {encoding: fs.EncodingType.Base64}))
        if (!url.startsWith(`${fs.documentDirectory}aios-media/assets/`)) throw failure("INVALID_CAPTURE")
        return withMetaPerceptionFile(url, () => fs.readAsStringAsync(url, {encoding: fs.EncodingType.Base64}))
      },
      discard: (assetId, owner) => phonePhotoCoordinator.hasX3PerceptionFrame(assetId)
        ? phonePhotoCoordinator.discardX3PerceptionFrame(assetId, owner)
        : isMetaTransientFrameId(assetId) ? discardMetaPerceptionFrame(assetId, owner) : mediaStore.remove(assetId, owner),
      frameDiff: url => url.startsWith(`${fs.cacheDirectory}aios-x3-look/`)
        ? phonePhotoCoordinator.withX3PerceptionFile(url, PERCEPTION_CAMERA_OWNER, () => BluetoothSdk.measureRuntimeFrame(url))
        : withMetaPerceptionFile(url, () => BluetoothSdk.measureRuntimeFrame(url)),
      resetFrameDiff: () => BluetoothSdk.resetRuntimeFrameComparison(),
      id: mediaId, error: error => report(error), log: (event, detail) => console.info(event, JSON.stringify(detail)),
    })
    this.bus = new PerceptionBus({
      now, capture: ready => this.frames.capture(ready), floorMs: Math.round(1000 / 24),
      microphone: enabled => micStateCoordinator.setOwnerRequirements(PERCEPTION_MIC_OWNER, {pcm: enabled, lc3: false}),
      videoWanted: (wanted, continuous, requestedFps) => this.frames.setWanted(wanted, continuous, requestedFps),
      error: error => report(error),
      timer: timers,
    })
    phonePhotoCoordinator.setSharedSnapshotSource(async (owner, request, signal) => {
      // The source's own capture must stay on Native; asking its Bus again would await itself.
      if (owner === PERCEPTION_CAMERA_OWNER || !isMetaSelected() || !this.frames.isHeld() || !this.bus.wantsVideo()) return undefined
      const device = this.device
      if (!device) return undefined
      const saved = await saveSharedMetaSnapshot({
        now, current: () => this.device === device && isMetaSelected() && this.bus.wantsVideo(),
        capabilities: () => device.capabilities(), frame: () => this.bus.requestFrame({maxAgeMs: 1000}), store: mediaStore,
        write: async (id, frame) => {
          const folder = `${fs.documentDirectory}aios-meta-capture/`
          await fs.makeDirectoryAsync(folder, {intermediates: true})
          const uri = `${folder}${id}.jpg`
          await fs.writeAsStringAsync(uri, frame.data, {encoding: fs.EncodingType.Base64})
          const info = await fs.getInfoAsync(uri)
          if (!info.exists || info.isDirectory || info.size < 1 || info.size > 5_000_000) throw failure("INVALID_CAPTURE")
          return {uri, bytes: info.size}
        },
      }, owner, request, signal)
      console.info("AIOS_SHARED_FRAME_SAVED", JSON.stringify({owner, request, id: saved.id, deviceId: saved.device_id,
        captureLowerBoundMs: saved.captureLowerBoundMs, frameAgeMs: saved.frame_age_ms}))
      return saved
    })
    this.miniapps = new PerceptionMiniappAdapter({
      log: (event, detail) => console.info(event, JSON.stringify(detail)),
      programs: {
        references: (frame,owner,stream) => this.layer2.programReferences(frame,owner,stream),
        revoke: stream => this.layer2.revokeProgramStream(stream),
        report: (owner,stream,report,current) => this.layer2.reportProgram(owner,stream,report,async()=>{await current();return this.experiences.programBinding(owner)}),
      },
      bus: this.bus, hub: this.hub, backend: this.backend, now, epochNow: () => Date.now(), id: mediaId,
      sensorUse: (name, permission, useId) => this.experiences.sensorUse(name, permission, useId),
      granted: async name => nativeGranted(name) ?? appPermissionPolicy.granted(name, await currentPermissionManifest(name).catch(() => undefined)),
      forward: (name, stream, data) => {localMiniappRuntime.deliverEvent(name, stream, data)},
      device: () => ({
        limits: {fps: isMetaSelected() ? 24 : 2, max_resolution: "540p"},
        // Same ordered HFP → stream start as the Runtime's Activities (see av-coordination.ts).
        simultaneousAudioVideo: isMetaSelected() || (isX3Selected() && x3Audio.configured()),
        glassesBattery: isX3Selected() ? null : isMetaSelected() ? this.metaBattery : (() => {const level = useGlassesStore.getState().batteryLevel; return typeof level === "number" && level >= 0 ? level : null})(),
      }),
      schedule: fn => {BgTimer.setTimeout(fn, 0)},
    })
    this.layer2 = new PhoneRealtimeController({
      timingScope: realityTimingAccount,
      native: layer2Native(),
      legacy: native => new Layer2Controller({
      native,
      traceFrame: traceId => {
        const sdk = BluetoothSdk as typeof BluetoothSdk & {markRuntimeFrameTrace?: (traceId: string) => boolean}
        sdk.markRuntimeFrameTrace?.(traceId)
      },
      traceFrameStage: (traceId, stage) => {BluetoothSdk.markRuntimeFrameStage?.(traceId, stage)},
      request: (path, method, body, signal) => this.experiences.request(path, method, body, signal),
      lease: () => this.backend.source(),
      cameraReady: async () => {const caps = await this.device?.capabilities(); return !!caps?.connected && !!caps.camera},
      bus: this.bus, maxFps: () => isMetaSelected() ? 24 : 2,
      now, epochNow: () => Date.now(), random: Math.random,
      timers: {setInterval: (fn, ms) => BgTimer.setInterval(fn, ms), clearInterval: id => BgTimer.clearInterval(id as number)},
      log: (event, detail) => console.info(event, JSON.stringify(detail ?? {})),
      error: error => report(error),
      }),
      request: (path, method, body, signal) => this.experiences.request(path, method, body, signal, 8000),
      lease: () => this.backend.source(),
      bus: this.bus,
      deviceKey: () => {
        const snapshot = hostPlatform.getSnapshot()
        return snapshot.connection.state === "connected" ? snapshot.device?.id ?? null : null
      },
      // Speech does not own the vision model. Native-model contention is handled
      // by PhoneRealtimeController's shared lease and drain, not a speech gate.
      canCompute: () => true,
      maxFps: () => isMetaSelected() ? 24 : 2,
      now,
      timers: {setInterval: (fn, ms) => BgTimer.setInterval(fn, ms), clearInterval: id => BgTimer.clearInterval(id as number)},
      log: (event, detail) => console.info(event, JSON.stringify(detail)),
      error: error => report(error),
    })
  }

  /** Called once by the miniapp host when the engine starts. */
  start() {
    if (this.started) return
    this.started = true
    this.miniapps.start()
    this.experiences.start()
    this.uplink.start()
    this.frames.tap = (url, capturedAt) => this.layer2.tap(url, capturedAt)
    this.layer2.start()
    const bindingKey = () => {
      const s = hostPlatform.getSnapshot()
      return `${s.device?.profile}:${s.device?.id}:${s.connection.state}`
    }
    let binding = bindingKey()
    const notificationGate = new FrameNotificationGate()
    const frameNotifications = metaNative?.addListener("frameAvailable", event => {
      const state = hostPlatform.getSnapshot()
      if (!this.started || !isMetaSelected() || state.connection.state !== "connected") return
      const key = notificationGate.accept(event, state.device?.id)
      if (key) this.bus.frameAvailable(key)
    })
    const invalidate = () => {void this.layer2.invalidate().catch(this.report)}
    const offDevice = hostPlatform.subscribe(() => {
      const next = bindingKey()
      if (next !== binding) {binding = next; notificationGate.reset(); this.bus.resetFrameNotifications(); invalidate()}
    })
    const resetTiming = () => {notificationGate.reset(); this.bus.resetFrameNotifications(); realityTiming.clear(); invalidate()}
    const offAccount = onSessionChange(resetTiming)
    const offSource = subscribeHubSource(resetTiming)
    this.stopNodeBindings = () => {frameNotifications?.remove(); this.bus.resetFrameNotifications(); offDevice(); offAccount(); offSource()}
    this.stopProviders = startSignalProviders(this.hub, {
      now,
      onPhoneState,
      onHeadUp: fn => {const sub = BluetoothSdk.addListener("head_up", event => {if (!isX3Selected()) fn(event.up)}); return () => sub.remove()},
      onSpeaking: fn => {const sub = BluetoothSdk.addListener("speaking_status", event => {if (!isX3Selected()) fn(event.speaking)}); return () => sub.remove()},
      onGlassesBattery: fn => {
        const sub = BluetoothSdk.addListener("battery_status", event => {if (!isMetaSelected() && !isX3Selected()) fn(event.level, event.charging)})
        const off = hostPlatform.onEvent(event => {
          if (!isMetaSelected() || event.name !== "aios.status.snapshot") return
          const level = event.payload.battery_percent
          this.metaBattery = typeof level === "number" && Number.isFinite(level) && level >= 0 && level <= 100 ? level : null
          fn(this.metaBattery, event.payload.charging === true)
        })
        if (isMetaSelected()) void hostPlatform.execute("aios.status.inspect", {}).catch(this.report)
        return () => {sub.remove(); off()}
      },
      onGlassesConnection: fn => {
        // For speech the glasses count as connected while their Bluetooth audio is recording, even if the
        // Meta AI (DAT) link that only the camera needs is down; otherwise every spoken reply is suppressed.
        const audioUp = () => {
          const route = BluetoothSdk.getSelectedBluetoothAudio() as {state?: unknown; targetName?: unknown}
          return route.state === "recording" && typeof route.targetName === "string" && !!route.targetName
        }
        const read = () => isX3Selected()
          ? hostPlatform.getSnapshot().device?.profile === "aios.device.rayneo-x3-pro" && hostPlatform.getSnapshot().connection.state === "connected"
          : isMetaSelected()
          ? hostPlatform.getSnapshot().connection.state === "connected" || audioUp()
          : isGlassesConnected(useGlassesStore.getState().connection)
        let last: boolean | undefined
        const publish = () => {
          const connected = read()
          if (!connected || !isMetaSelected()) this.metaBattery = null
          last = connected
          fn(connected)
        }
        publish()
        const offMeta = hostPlatform.subscribe(publish)
        const offMentra = useGlassesStore.subscribe((state: {connection: Parameters<typeof isGlassesConnected>[0]}) => isGlassesConnected(state.connection), publish)
        const timer = BgTimer.setInterval(() => {if (isMetaSelected() && read() !== last) publish()}, 3000)
        return () => {offMeta(); offMentra(); BgTimer.clearInterval(timer)}
      },
      onCameraAvailable: fn => {
        // Meta glasses report their connection through the host platform, not the Mentra store.
        const connected = () => isMetaSelected() ? hostPlatform.getSnapshot().connection.state === "connected" : isGlassesConnected(useGlassesStore.getState().connection)
        const check = () => fn(isX3Selected()
          ? hostPlatform.getSnapshot().device?.profile === "aios.device.rayneo-x3-pro" && hostPlatform.getSnapshot().capabilities.some(c => c.id === "aios.photo" && c.availability === "available")
          : connected() && metaMedia.diagnostics().mediaOwner === null)
        check()
        const timer = BgTimer.setInterval(check, 5000)
        return () => BgTimer.clearInterval(timer)
      },
      onDisplayAvailable: fn => {
        // Ray-Ban Meta has no screen; Mentra-family glasses say so in their capabilities.
        const read = (): boolean | undefined => {
          if (isX3Selected()) return hostPlatform.getSnapshot().device?.profile === "aios.device.rayneo-x3-pro" && hostPlatform.getSnapshot().capabilities.some(c => c.id === "aios.display" && c.availability === "available")
          if (isMetaSelected()) return false
          const capabilities = (engine.glasses.capabilities() as {hasDisplay?: boolean} | null | undefined)
          return typeof capabilities?.hasDisplay === "boolean" ? capabilities.hasDisplay : undefined
        }
        let last: boolean | undefined | null = null
        const publish = () => {const value = read(); if (value !== last) {last = value; fn(value)}}
        publish()
        const offMeta = hostPlatform.subscribe(publish)
        const offMentra = useGlassesStore.subscribe(publish)
        return () => {offMeta(); offMentra()}
      },
      onPcm: fn => {
        const sub = BluetoothSdk.addListener("mic_pcm", event => {if (!isX3Selected() && event.sampleRate === 16000 && event.channels === 1 && event.bitsPerSample === 16) fn(new Uint8Array(event.pcm))})
        return () => sub.remove()
      },
      onLocation: fn => {const sub = BluetoothSdk.addListener("local_location", (event: {lat: number; lng: number; accuracy: number; timestamp: number}) => fn(event)); return () => sub.remove()},
      phoneBattery: async () => {
        const level = await Battery.getBatteryLevelAsync()
        const state = await Battery.getBatteryStateAsync()
        return level < 0 ? null : {level: Math.round(level * 100), charging: state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL}
      },
      calendarBusy: async () => {
        const at = Date.now()
        try {
          const result = await listPhoneCalendarEvents({startsAt: new Date(at - 60_000).toISOString(), endsAt: new Date(at + 60_000).toISOString(), limit: 10})
          // Titles never leave this function; only "an event is on" does. Availability is not exposed by the calendar helper, so any timed event counts.
          return result.events.some(event => !event.allDay)
        } catch (error) {
          return error instanceof PhoneCalendarError && String((error as {code?: unknown}).code) === "PERMISSION_DENIED" ? "permission_denied" : "not_supported"
        }
      },
      localTime: at => localTimeOf(new Date(Date.now() - (now() - at))),
      interval: (fn, ms) => {const timer = BgTimer.setInterval(fn, ms); return () => BgTimer.clearInterval(timer)},
    })
  }
  stop() {
    if (!this.started) return
    this.started = false
    this.stopProviders?.(); this.stopProviders = undefined
    this.stopNodeBindings?.(); this.stopNodeBindings = undefined
    this.layer2.stop()
    this.frames.tap = null
    this.uplink.close()
    this.experiences.stop()
    this.miniapps.close()
  }
  /** The device bridge registers the selected glasses; returns the detach function. */
  attachDevice(device: PerceptionDevice): () => void {
    void this.layer2.invalidate().catch(this.report)
    this.device = device
    return () => {if (this.device === device) {this.device = null; void this.layer2.invalidate().catch(this.report)}}
  }
  /**
   * Attach the device channel so signals actually reach the Reality Runtime.
   * `send` returns false while the socket is closed; the batch is then kept and
   * retried. Detaching falls back to keeping batches in memory only.
   */
  attachUplink(send: (message: SignalsMessage) => boolean): () => void {
    const socket = new SocketSignalReporter(send)
    const both: SignalReporter = {report: readings => {this.reporter.report(readings); socket.report(readings)}}
    this.uplink.reporter = both
    this.uplink.resync()
    return () => {if (this.uplink.reporter === both) {this.uplink.reporter = this.reporter; this.backend.reset()}}
  }
  traceLoadState() {
    const state = this.layer2.traceLoadState()
    return {guardian_enabled: state.active, guardian_conditions: state.conditions,
      camera_state: this.frames.isHeld() ? "held" : "idle"}
  }
  diagnostics() {
    return {bus: this.bus.snapshot(), layer2: this.layer2.snapshot(), streams: this.miniapps.openStreams(), cameraHeld: this.frames.isHeld(), signals: this.hub.known().length, reportedBatches: this.reporter.batches.length}
  }
}

let instance: PerceptionHost | undefined
/** Lazily built so importing this module never touches native code at load time. */
export function perceptionHost(report: (error: unknown) => void = error => console.warn("AIOS_PERCEPTION", error instanceof Error ? error.message : String(error))): PerceptionHost {
  if (!instance) {
    instance = new PerceptionHost(report)
    observePhoneTraceContext(() => {
      return instance!.traceLoadState()
    })
  }
  return instance
}
