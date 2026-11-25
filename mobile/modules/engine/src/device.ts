import type {MicStateCoordinator} from "./services/MicStateCoordinatorCore"
import type {DeviceGallery} from "./services/DeviceGallery"
import {PhoneStreamCoordinator, type StreamDevice, type StreamStatusUpdate} from "./services/PhoneStreamCoordinatorCore"
import type {StreamLifecycleTimerApi} from "./services/StreamLifecycleController"
import {PhonePhotoCoordinator} from "./services/PhonePhotoCoordinatorCore"
import {LocalPhotoDelivery, type LocalPhotoReceiver} from "./services/LocalPhotoDelivery"
import type {
  BluetoothSdkModule as BluetoothSdkPublicModule,
  BluetoothSdkEventMap,
  BluetoothSdkEventName,
  PublicGlassesStatus,
} from "@mentra/bluetooth-sdk"
import {PhoneVideoCoordinator} from "./services/PhoneVideoCoordinatorCore"
import {decideReconnect} from "./services/ConnectionCoordinator"
import {createGlassesStore} from "./stores/glasses"
import {DeviceStatusProjection} from "./services/DeviceStatusProjection"
import {projectDeviceStateEvent} from "./services/DeviceEventProjection"
import {isGlassesReady} from "./services/connectionPredicates"
import {DisplayProcessor} from "./services/DisplayProcessorCore"

// This internal fork entry owns the phone's device pipeline. It has no auth,
// cloud uplink, model, or MiniApp bootstrap. The full upstream entry is retained.
export type DeviceMethod =
  | "cancelConnectionAttempt"
  | "showDashboard"
  | "setScreenDisabled"
  | "setPreferredMic"
  | "setVoiceActivityDetectionEnabled"
  | "setLoudnessGateEnabled"
  | "setOwnAppAudioPlaying"
  | "setCameraFov"
  | "setCameraTuningConfig"
  | "warmUpCamera"
  | "stopCameraWarmUp"
  | "setVideoRecordingDefaults"
  | "setMaxVideoRecordingDuration"
  | "setSystemTime"
  | "ping"
  | "getDefaultDevice"
  | "setDefaultDevice"
  | "startScan"
  | "scan"
  | "stopScan"
  | "connect"
  | "connectDefault"
  | "disconnect"
  | "forget"
  | "displayText"
  | "clearDisplay"
  | "setMicState"
  | "setGlassesMediaVolume"
  | "getGlassesMediaVolume"
  | "requestPhoto"
  | "queryGalleryStatus"
  | "setGalleryModeEnabled"
  | "startVideoRecording"
  | "stopVideoRecording"
  | "queryVideoRecordingStatus"
  | "startStream"
  | "stopStream"
  | "requestWifiScan"
  | "sendWifiCredentials"
  | "forgetWifiNetwork"
  | "setHotspotState"
  | "rgbLedControl"
  | "requestVersionInfo"
  | "queryOtaStatus"
  | "startOtaUpdate"
  | "setImuEnabled"
export interface DeviceServices {
  settings?: {
    start(): Promise<void>
    stop(): Promise<void>
    save(method: DeviceMethod, args: readonly unknown[], result: unknown): Promise<void>
  }
  store?: ReturnType<typeof createGlassesStore>
  photo?: PhonePhotoCoordinator
  video?: PhoneVideoCoordinator
  stream?: PhoneStreamCoordinator
  takeStreamStopReply?: () => BluetoothSdkEventMap["stream_status"] | undefined
  gallery?: DeviceGallery
  microphone?: MicStateCoordinator
  display?: {present(text: string): Promise<void>; clear(): Promise<void>; stop(): void}
  ota?: {start(): void; stop(): void}
}
type MethodResult<K extends DeviceMethod> = Awaited<ReturnType<BluetoothSdkPublicModule[K]>>
const identityMethods = new Set<DeviceMethod>([
  "cancelConnectionAttempt",
  "getDefaultDevice",
  "setDefaultDevice",
  "startScan",
  "scan",
  "stopScan",
  "connect",
  "connectDefault",
  "disconnect",
  "forget",
])
type BridgeSender = (payload: {type: "enable_i2s" | "disable_i2s"}) => Promise<void>

export class DeviceEngine {
  private nativeLinkConnected = false
  private linkListeners = new Set<(connected: boolean) => void>()
  private streamListeners = new Set<(event: StreamStatusUpdate) => void>()
  onStreamStatus(fn: (event: StreamStatusUpdate) => void): () => void {
    this.streamListeners.add(fn)
    return () => {
      this.streamListeners.delete(fn)
    }
  }
  private stream?: PhoneStreamCoordinator
  private streamStopReply?: BluetoothSdkEventMap["stream_status"]
  private photo?: PhonePhotoCoordinator
  private photoDelivery?: LocalPhotoDelivery
  private video: PhoneVideoCoordinator
  private store = createGlassesStore()
  private projection: DeviceStatusProjection
  private running = false
  private epoch = 0
  private lifetime = 0
  private subscriptions = new Set<() => void>()
  private warmups = new Set<string>()
  private owned = {microphone: false, stream: false, scan: false}
  private pending = new Set<Promise<unknown>>()
  private starting: Promise<void> | null = null
  private display = new DisplayProcessor(
    {},
    {
      model: () => this.store.getState().deviceModel ?? undefined,
      status: () => this.store.getState(),
      subscribe: (fn) =>
        this.store.subscribe(
          (s) => s.deviceModel,
          (model) => fn(model ?? undefined),
        ),
    },
  )

  constructor(
    private sdk: BluetoothSdkPublicModule,
    private sendBridge?: BridgeSender,
    receiver?: LocalPhotoReceiver,
    private streaming?: {
      device: StreamDevice
      timers?: StreamLifecycleTimerApi
      subscribeAck?: (fn: (event: import("@mentra/bluetooth-sdk").KeepAliveAckEvent) => void) => () => void
    },
    private services: DeviceServices = {},
  ) {
    this.store = services.store ?? this.store
    this.stream = services.stream
    if (streaming && !this.stream) {
      this.stream = new PhoneStreamCoordinator(
        {},
        {
          sdk: {
            startExternallyManagedStream: (params) => streaming.device.startExternallyManagedStream(params),
            sendExternallyManagedStreamKeepAlive: (params) =>
              streaming.device.sendExternallyManagedStreamKeepAlive(params),
            stopStream: async () => {
              const reply = await streaming.device.stopStream()
              this.streamStopReply = reply
              return reply
            },
          },
          timers: streaming.timers,
          linkSource: {
            isConnected: () => this.nativeLinkConnected,
            subscribe: (listener) => {
              this.linkListeners.add(listener)
              return () => {
                this.linkListeners.delete(listener)
              }
            },
          },
        },
      )
    }
    this.stream?.subscribeStatus((_owner, event) => {
      if (this.running && event.source === "coordinator") for (const fn of this.streamListeners) fn(event)
    })
    this.photo = services.photo
    if (receiver && !this.photo) {
      this.photoDelivery = new LocalPhotoDelivery(receiver)
      this.photo = new PhonePhotoCoordinator(sdk, () => this.store.getState().connection, this.photoDelivery)
    }
    this.video = services.video ?? new PhoneVideoCoordinator(sdk, () => this.store.getState().connection)
    this.projection = new DeviceStatusProjection(sdk, (status) => {
      const current = this.store.getState()
      if (current.connection.state === "connected" && status.connection && status.connection.state !== "connected") {
        this.epoch++
        this.releaseResources(true)
      }
      if (
        Object.entries(status).some(
          ([key, value]) => JSON.stringify(current[key as keyof typeof current]) !== JSON.stringify(value),
        )
      )
        current.setGlassesInfo(status)
      if (status.connection) {
        const connected = status.connection.state === "connected"
        if (connected !== this.nativeLinkConnected) {
          this.nativeLinkConnected = connected
          for (const fn of this.linkListeners) fn(connected)
        }
      }
      this.services.gallery?.project(this.status())
      if (status.connection?.state === "disconnected") {
        if (this.store.getState().otaUpdateAvailable !== null) this.store.getState().setOtaUpdateAvailable(null)
      }
    })
  }

  start(): Promise<void> {
    if (this.starting) return this.starting
    if (this.running) return Promise.resolve()
    const epoch = ++this.epoch
    const started = this.begin(epoch)
    this.starting = started
    void started.then(
      () => {
        this.starting = null
      },
      () => {
        this.starting = null
      },
    )
    return started
  }

  private async begin(epoch: number): Promise<void> {
    // Drain old native commands before restarting: a late disable from an old
    // microphone request must never silence a new session's microphone.
    if (this.pending.size) await Promise.allSettled([...this.pending])
    if (epoch !== this.epoch) throw {code: "stale_session"}
    try {
      if (this.services.settings) await this.services.settings.start()
      if (epoch !== this.epoch) throw {code: "stale_session"}
    } catch (error) {
      await this.services.settings?.stop()
      throw error
    }
    this.running = true
    this.display.attachToRuntime()
    this.lifetime++
    this.services.ota?.start()
    console.info("AIOS_DEVICE_ENGINE " + JSON.stringify({phase: "start", epoch: this.epoch}))
    this.addListener("battery_status", (data) =>
      projectDeviceStateEvent(this.store.getState(), {name: "battery_status", data}),
    )
    this.addListener("wifi_status_change", (data) =>
      projectDeviceStateEvent(this.store.getState(), {name: "wifi_status_change", data}),
    )
    this.addListener("hotspot_status_change", (data) =>
      projectDeviceStateEvent(this.store.getState(), {name: "hotspot_status_change", data}),
    )
    if (this.stream) {
      this.addListener("stream_status", (event) => this.stream?.handleGlassesStatus(event))
      const remove = this.streaming?.subscribeAck?.((event) => this.stream?.handleKeepAliveAck(event))
      if (remove) this.subscriptions.add(remove)
    }
    this.addListener("video_recording_status", (event) => {
      if (event.requestId && (event.status === "recording_stopped" || event.status === "not_recording"))
        this.video.handleRecordingStopped(event.requestId)
    })
    this.addListener("glasses_session_changed", () => {
      this.epoch++
      this.releaseResources()
      this.store.getState().reset()
      this.services.gallery?.project(this.status())
    })
    try {
      await this.projection.start()
      if (epoch === this.epoch) await this.services.gallery?.start()
      if (epoch !== this.epoch) throw {code: "stale_session"}
    } catch (error) {
      this.stop()
      throw error
    }
  }

  stop(): void {
    this.running = false
    this.lifetime++
    this.epoch++
    this.projection.stop()
    this.display.detachFromRuntime()
    this.services.display?.stop()
    this.services.ota?.stop()
    if (this.services.settings) {
      const stopped = this.services.settings.stop()
      this.pending.add(stopped)
      void stopped.finally(() => this.pending.delete(stopped)).catch(console.error)
    }
    for (const remove of [...this.subscriptions]) remove()
    this.releaseResources()
    if (this.services.gallery) {
      const stopped = this.services.gallery.stop()
      this.pending.add(stopped)
      void stopped.then(
        () => this.pending.delete(stopped),
        () => this.pending.delete(stopped),
      )
    }
    this.store.getState().reset()
  }

  private releaseResources(linkLost = false): void {
    if (this.services.gallery) {
      const cancelled = this.services.gallery.cancel()
      this.pending.add(cancelled)
      void cancelled.then(
        () => this.pending.delete(cancelled),
        () => this.pending.delete(cancelled),
      )
    }
    for (const id of this.warmups) {
      const stop = this.sdk.stopCameraWarmUp(id)
      this.pending.add(stop)
      void stop.then(
        () => this.pending.delete(stop),
        () => this.pending.delete(stop),
      )
    }
    this.warmups.clear()
    if (this.photo) {
      const releasePhoto = this.photo.cancelForApp("aios.glass.platform").then(() => this.photoDelivery?.stop())
      this.pending.add(releasePhoto)
      void releasePhoto.then(
        () => this.pending.delete(releasePhoto),
        () => this.pending.delete(releasePhoto),
      )
    }
    const releaseVideo = this.video.stopForApp("aios.glass.platform")
    this.pending.add(releaseVideo)
    void releaseVideo.then(
      () => this.pending.delete(releaseVideo),
      () => this.pending.delete(releaseVideo),
    )
    this.services.microphone?.setOwnerRequirements("aios.glass.platform", {pcm: false, lc3: false})
    this.services.microphone?.clearMiniappGateOverrides("aios.glass.platform")
    const owned = this.owned
    this.owned = {microphone: false, stream: linkLost && !!this.stream && owned.stream, scan: false}
    if (owned.microphone) void this.applyHostMic(false, false).catch(() => {})
    if (owned.stream && !(linkLost && this.stream)) {
      const stop = this.stream ? this.stream.stop("aios.glass.platform") : this.sdk.stopStream()
      this.pending.add(stop)
      void stop.then(
        () => this.pending.delete(stop),
        () => this.pending.delete(stop),
      )
    }
    if (owned.scan) void this.sdk.stopScan().catch(() => {})
  }

  private async applyHostMic(enabled: boolean, lc3: boolean): Promise<void> {
    this.services.microphone?.setOwnerRequirements("aios.glass.platform", {pcm: enabled && !lc3, lc3: enabled && lc3})
    const union = this.services.microphone?.requirements() ?? {pcm: enabled && !lc3, lc3: enabled && lc3}
    await this.sdk.setMicState(union.pcm || union.lc3, true, false, union.lc3)
  }

  async galleryOperation(operation: "list" | "sync" | "cancel") {
    if (!this.running) throw {code: "stale_session"}
    if (!this.services.gallery) throw {code: "service_unavailable"}
    const epoch = this.epoch
    const assets = operation === "list" ? await this.services.gallery.list() : await this.services.gallery[operation]()
    if (!this.running || epoch !== this.epoch) throw {code: "stale_session"}
    return assets ?? []
  }
  async getGlassesStatus(): Promise<PublicGlassesStatus> {
    await this.projection.refresh()
    return this.status()
  }

  status(): PublicGlassesStatus {
    const state = this.store.getState()
    // Strip store actions and detach nested native status objects from consumers.
    return JSON.parse(JSON.stringify(state)) as PublicGlassesStatus
  }

  subscribeGlassesStatus(listener: (status: PublicGlassesStatus) => void): () => void {
    const unsubscribe = this.store.subscribe(() => {
      if (this.running) listener(this.status())
    })
    const remove = () => {
      unsubscribe()
      this.subscriptions.delete(remove)
    }
    this.subscriptions.add(remove)
    return remove
  }

  addListener<K extends BluetoothSdkEventName>(
    name: K,
    listener: (event: BluetoothSdkEventMap[K]) => void,
  ): {remove: () => void} {
    let active = true
    const sub = this.sdk.addListener(name, (event) => {
      if (!active || !this.running) return
      if (name === "photo_response" && this.photo) {
        const response = event as BluetoothSdkEventMap["photo_response"]
        if (response.requestId && this.photo.owns(response.requestId)) {
          if (response.state === "error")
            this.photo.handlePhotoError(
              response.requestId,
              response.errorCode ?? "photo_failed",
              "Device capture failed",
            )
          return
        }
      }
      if (["mic_pcm", "mic_lc3", "speaking_status"].includes(name) && !this.owned.microphone) return
      listener(event)
    })
    const remove = () => {
      if (!active) return
      active = false
      sub.remove()
      this.subscriptions.delete(remove)
    }
    this.subscriptions.add(remove)
    return {remove}
  }

  simulatedButton(): BluetoothSdkEventMap["button_press"] & {simulated: true} {
    if (!this.running || !isGlassesReady(this.store.getState().connection)) throw {code: "glasses_not_ready"}
    return {buttonId: "simulated-action", pressType: "short", timestamp: Date.now(), simulated: true}
  }

  async reconnectOnForeground(): Promise<void> {
    const device = await this.sdk.getDefaultDevice()
    const connection = this.store.getState().connection
    const decision = decideReconnect({
      reconnectOnForeground: true,
      defaultWearable: device?.model,
      isSimulated: device?.model === "Simulated Glasses",
      connected: connection.state === "connected",
      nativeLinkBusy: ["scanning", "connecting", "bonding"].includes(connection.state),
      hasDefaultDevice: device !== null,
      searching: this.owned.scan,
    })
    if (decision.kind === "connect") await this.call("connectDefault")
  }

  async setSpeakerRoute(enabled: boolean): Promise<void> {
    if (!this.running) throw {code: "stale_session"}
    if (!isGlassesReady(this.store.getState().connection)) throw {code: "glasses_not_ready"}
    if (!this.sendBridge) throw {code: "unsupported_device"}
    const epoch = this.epoch
    await this.sendBridge({type: enabled ? "enable_i2s" : "disable_i2s"})
    if (!this.running || epoch !== this.epoch) throw {code: "stale_session"}
  }

  call<K extends DeviceMethod>(method: K, ...args: Parameters<BluetoothSdkPublicModule[K]>): Promise<MethodResult<K>> {
    const request = this.execute(method, ...args)
    this.pending.add(request)
    void request.then(
      () => this.pending.delete(request),
      () => this.pending.delete(request),
    )
    return request
  }

  private async execute<K extends DeviceMethod>(
    method: K,
    ...args: Parameters<BluetoothSdkPublicModule[K]>
  ): Promise<MethodResult<K>> {
    if (!this.running) throw {code: "stale_session"}
    if (!identityMethods.has(method) && !isGlassesReady(this.store.getState().connection))
      throw {code: "glasses_not_ready"}
    const epoch = this.epoch
    console.info("AIOS_DEVICE_ENGINE " + JSON.stringify({phase: "command", method, epoch}))
    const lifetime = this.lifetime
    // The native transport still owns protocol, timeouts and retries. Engine owns
    // device state, render preparation and the lifetime of requested resources.
    const resource =
      method === "setMicState"
        ? "microphone"
        : method === "startStream"
        ? "stream"
        : method === "startScan" || method === "scan"
        ? "scan"
        : null
    if (resource) this.owned[resource] = method !== "setMicState" || args[0] === true
    try {
      if (method === "warmUpCamera") {
        const [params] = args as Parameters<BluetoothSdkPublicModule["warmUpCamera"]>
        if (params.requestId) this.warmups.add(params.requestId)
      }
      let result: MethodResult<K>
      if (method === "setMicState" && this.services.microphone) {
        const [enabled, , , lc3] = args as Parameters<BluetoothSdkPublicModule["setMicState"]>
        result = (await this.applyHostMic(enabled, !!lc3)) as MethodResult<K>
      } else if (
        (method === "setVoiceActivityDetectionEnabled" || method === "setLoudnessGateEnabled") &&
        this.services.microphone
      ) {
        const [enabled] = args as [boolean]
        result = (await this.services.microphone.setMiniappGateOverride(
          "aios.glass.platform",
          method === "setVoiceActivityDetectionEnabled" ? "vad" : "loudnessGate",
          enabled,
        )) as MethodResult<K>
      } else if (method === "startStream" && this.stream) {
        const [params] = args as Parameters<BluetoothSdkPublicModule["startStream"]>
        const started = await this.stream.startUnmanaged("aios.glass.platform", {
          streamId: params.streamId,
          streamUrl: params.streamUrl,
          captureAudio: params.captureAudio,
          video: params.video,
          audio: params.audio,
          sound: params.sound,
        })
        result = {
          type: "stream_status",
          kind: "lifecycle",
          streamId: started.streamId,
          status: started.status,
          resolvedConfig: started.resolvedConfig,
        } as MethodResult<K>
      } else if (method === "stopStream" && this.stream) {
        this.streamStopReply = undefined
        this.services.takeStreamStopReply?.()
        await this.stream.stop("aios.glass.platform")
        const reply = this.streamStopReply ?? this.services.takeStreamStopReply?.()
        if (!reply && this.services.stream) throw {code: "ownership_conflict"}
        result = (reply ?? (await this.sdk.stopStream())) as MethodResult<K>
      } else if (method === "requestPhoto" && this.photo) {
        const [params] = args as Parameters<BluetoothSdkPublicModule["requestPhoto"]>
        const photo = await this.photo.takePhoto("aios.glass.platform", {
          ...params,
          exposureTimeNs: params.exposureTimeNs ?? undefined,
          size: params.size,
          mode: params.mode,
          saveToGallery: params.save,
          sound: params.sound,
          transferMethod: params.transferMethod,
          compress: params.compress === "heavy" ? "high" : params.compress,
        })
        result = {
          type: "photo_response",
          state: "success",
          requestId: params.requestId,
          photoUrl: photo.photoUrl,
          contentType: photo.mimeType,
          fileSizeBytes: photo.size,
          uploadUrl: "",
          timestamp: Date.now(),
        } as MethodResult<K>
      } else if (method === "startVideoRecording") {
        const [recordingId, save, sound, settings] = args as Parameters<BluetoothSdkPublicModule["startVideoRecording"]>
        const started = await this.video.startRecordingWithStatus("aios.glass.platform", {
          recordingId,
          save,
          sound,
          ...settings,
        })
        result = started.status as MethodResult<K>
      } else if (method === "stopVideoRecording") {
        const [recordingId, uploadUrl, uploadAuthToken] = args as Parameters<
          BluetoothSdkPublicModule["stopVideoRecording"]
        >
        const stopped = await this.video.stopRecordingWithStatus("aios.glass.platform", recordingId, {
          uploadUrl,
          uploadAuthToken,
        })
        result = (stopped ?? (await this.sdk.queryVideoRecordingStatus(recordingId))) as MethodResult<K>
      } else if (method === "displayText") {
        const [text, x, y, fontSize] = args as Parameters<BluetoothSdkPublicModule["displayText"]>
        // Same G1 layout profile used by upstream DisplayProcessor for Simulator.
        // Explicit pixel/font commands preserve their native coordinate semantics.
        const prepared =
          x === undefined && y === undefined && fontSize === undefined
            ? (
                this.display.processDisplayEvent({view: "main", layout: {layoutType: "text_wall", text}})._lines ?? [
                  text,
                ]
              ).join("\n")
            : text
        result = (
          this.services.display && x === undefined && y === undefined && fontSize === undefined
            ? await this.services.display.present(text)
            : await this.sdk.displayText(prepared, x, y, fontSize)
        ) as MethodResult<K>
      } else if (method === "clearDisplay" && this.services.display) {
        result = (await this.services.display.clear()) as MethodResult<K>
      } else {
        const invoke = this.sdk[method] as (
          ...input: Parameters<BluetoothSdkPublicModule[K]>
        ) => Promise<MethodResult<K>>
        result = await invoke.apply(this.sdk, args)
      }
      // Pairing/reconnect deliberately replace the native connection, including
      // Simulator's constructor-connected → reset → connected sequence.
      if (!this.running || lifetime !== this.lifetime || (epoch !== this.epoch && !identityMethods.has(method))) {
        if (resource === "microphone" && args[0] === true) await this.applyHostMic(false, false)
        if (resource === "stream") {
          if (this.stream) await this.stream.stop("aios.glass.platform")
          else await this.sdk.stopStream()
        }
        if (method === "startVideoRecording") await this.video.stopForApp("aios.glass.platform")
        if (method === "warmUpCamera") {
          const [params] = args as Parameters<BluetoothSdkPublicModule["warmUpCamera"]>
          if (params.requestId) await this.sdk.stopCameraWarmUp(params.requestId)
        }
        if (resource === "scan") await this.sdk.stopScan()
        throw {code: "stale_session"}
      }
      if (this.services.settings) await this.services.settings.save(method, args, result)
      if (!this.running || lifetime !== this.lifetime) throw {code: "stale_session"}
      if (method === "stopCameraWarmUp") this.warmups.delete(args[0] as string)
      if (method === "stopStream") this.owned.stream = false
      if (method === "stopScan" || method === "scan") this.owned.scan = false
      return result
    } catch (error) {
      if (resource) this.owned[resource] = false
      if (resource === "microphone")
        this.services.microphone?.setOwnerRequirements("aios.glass.platform", {pcm: false, lc3: false})
      throw error
    }
  }
}
