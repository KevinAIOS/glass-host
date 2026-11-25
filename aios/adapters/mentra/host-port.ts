import type {MicStateCoordinator} from "../../../mobile/modules/engine/src/services/MicStateCoordinatorCore"
import type {DeviceGallery} from "../../../mobile/modules/engine/src/services/DeviceGallery"
import type {StreamDevice} from "../../../mobile/modules/engine/src/services/PhoneStreamCoordinatorCore"
import type {StreamLifecycleTimerApi} from "../../../mobile/modules/engine/src/services/StreamLifecycleController"
import type {LocalPhotoReceiver} from "../../../mobile/modules/engine/src/services/LocalPhotoDelivery"
import type {
  BluetoothSdkPublicModule,
  Device as NativeDevice,
  BluetoothSdkEventName,
  BluetoothSdkEventMap,
} from "../../../mobile/modules/bluetooth-sdk/src/BluetoothSdk.types"
import {DeviceEngine, type DeviceServices} from "../../../mobile/modules/engine/src/device"
import {mentraLive} from "../../../mobile/modules/engine/src/types/capabilities/mentra-live"
import {simulatedGlasses} from "../../../mobile/modules/engine/src/types/capabilities/simulated-glasses"
import {
  EVENT_CAPABILITIES,
  createCapabilityCatalog,
  createManifest,
  platformError,
  type Command,
  type Permission,
  type Result,
} from "../../packages/glass-contract/src/index.js"
import type {PlatformPort, PlatformSnapshot, EventBody} from "../../platform/facade"
import {mapCapabilityDeclarations} from "./capabilities"
import {mapConnection, mapDevice, mapInbound, mapNativeError, type Inbound} from "./events"
import {planCommand, type CommandPlan} from "./commands"

export type NativeDeviceStorage = {load(): NativeDevice | null; save(device: NativeDevice | null): void}
type Options = DeviceServices & {
  microphone?: MicStateCoordinator
  gallery?: DeviceGallery
  streaming?: {
    device: StreamDevice
    timers?: StreamLifecycleTimerApi
    subscribeAck?: (
      fn: (event: import("../../../mobile/modules/bluetooth-sdk/src/BluetoothSdk.types").KeepAliveAckEvent) => void,
    ) => () => void
  }
  photoReceiver?: LocalPhotoReceiver
  permissions: () => Permission[]
  /** Optional transport supplied by a device implementation, never the Agent Runtime connector. */
  sendBridge?: (payload: {type: "enable_i2s" | "disable_i2s"}) => Promise<void>
}
const bookkeeping = new Set([
  "aios.link",
  "aios.ready",
  "aios.scan-pair",
  "aios.connection-lifecycle",
  "aios.gallery",
  "aios.status",
])
const mappingHeader = {
  schema_version: 1 as const,
  device_session: "adapter-validation",
  generation: 1,
  sequence: 1,
  timestamp: 0,
  correlation_id: null,
}
function mapped(input: Inbound): EventBody {
  const result = mapInbound(input, mappingHeader)
  if (!result.ok) throw {code: "invalid_request"}
  return {name: result.value.name, payload: result.value.payload} as EventBody
}

function eventSignature(event: EventBody): string {
  if (event.name === "aios.photo.result") return `${event.name}:${event.payload.id}:${event.payload.uri}`
  return JSON.stringify(event)
}

/** Native identity, subscription ownership and SDK methods remain internal to this port. */
export class NativeHostPort implements PlatformPort {
  private devices = new Map<string, NativeDevice>()
  private state: PlatformSnapshot = {
    device: null,
    connection: {state: "disconnected"},
    capabilities: [],
    permissions: [],
  }
  private reconnectEnabled = true
  private observing = true
  private running = false
  private lifetime = 0
  private engine: DeviceEngine
  private responseEchoes = new Map<string, number>()
  private pendingResponses = new Set<string>()
  constructor(sdk: BluetoothSdkPublicModule, private storage: NativeDeviceStorage, private options: Options) {
    this.engine = new DeviceEngine(sdk, options.sendBridge, options.photoReceiver, options.streaming, options)
  }
  async start() {
    this.running = true
    this.lifetime++
    await this.engine.start()
    const saved = this.storage.load()
    if (saved) await this.engine.call("setDefaultDevice", saved)
  }
  stop() {
    this.running = false
    this.lifetime++
    this.engine.stop()
    this.responseEchoes.clear()
    this.pendingResponses.clear()
  }
  async foreground(): Promise<void> {
    if (!this.running || !this.reconnectEnabled) return
    const granted = this.options
      .permissions()
      .some((p) => p.id === "aios.permission.device" && p.scope === "host" && p.state === "granted")
    if (granted) await this.engine.reconnectOnForeground()
  }
  async snapshot(): Promise<PlatformSnapshot> {
    const [device, status] = await Promise.all([this.engine.call("getDefaultDevice"), this.engine.getGlassesStatus()])
    if (device) this.devices.set(device.id, device)
    const profile =
      device?.model === "Mentra Live"
        ? mentraLive
        : device?.model === "Simulated Glasses"
        ? simulatedGlasses
        : undefined
    const connection = mapConnection(status.connection)
    const ready = connection.state === "connected" && connection.ready
    const capabilities = (profile ? mapCapabilityDeclarations(profile) : createCapabilityCatalog()).map((c) => {
      const declaration = bookkeeping.has(c.id) ? ("supported" as const) : c.declaration
      // The native simulator's speaker API is phone-side; K900 volume/route commands cannot drive it.
      const simulatorUnavailable =
        device?.model === "Simulated Glasses" && ["aios.speaker", "aios.gallery"].includes(c.id)
      return {
        ...c,
        declaration,
        availability:
          declaration === "supported" && ready && !simulatorUnavailable
            ? ("available" as const)
            : ("unavailable" as const),
      }
    })
    const permissions = this.options.permissions().map((p) => ({...p}))
    // Simulator input/display and identity operations do not touch protected phone hardware.
    if (!device || device.model === "Simulated Glasses") {
      for (const id of [
        "aios.permission.device",
        "aios.permission.input",
        "aios.permission.display",
        "aios.permission.status",
      ] as const) {
        const index = permissions.findIndex((p) => p.id === id && p.scope === "host")
        const grant = {id, scope: "host" as const, state: "granted" as const}
        if (index >= 0) permissions[index] = grant
        else permissions.push(grant)
      }
    }
    this.state = {device: device ? mapDevice(device) : null, connection, capabilities, permissions}
    return this.state
  }
  listen(emit: (body: EventBody) => void, changed: () => void, reset: () => void): () => void {
    let active = true
    const cleanups: (() => void)[] = []
    const deliver = (input: Inbound) => {
      if (active) {
        try {
          const body = mapped(input)
          const capability = this.state.capabilities.find((c) => c.id === EVENT_CAPABILITIES[body.name])
          if (
            body.name !== "aios.error" &&
            (!capability ||
              capability.permissions.some(
                (id) =>
                  !(
                    this.state.device?.profile === "aios.device.simulator"
                      ? this.state.permissions
                      : this.options.permissions()
                  ).some((p) => p.id === id && p.state === "granted" && p.scope === "host"),
              ))
          )
            return
          emit(body)
        } catch (error) {
          emit({name: "aios.error", payload: mapNativeError(error)})
        }
      }
    }
    const listen = <K extends BluetoothSdkEventName>(name: K, fn: (event: BluetoothSdkEventMap[K]) => void) => {
      const sub = this.engine.addListener(name, (event) => {
        if (active) fn(event)
      })
      cleanups.push(() => sub.remove())
    }
    cleanups.push(
      this.engine.subscribeGlassesStatus(() => {
        if (active) changed()
      }),
    )
    cleanups.push(this.engine.onStreamStatus((data) => deliver({source: "streamCoordinator", data})))
    listen("default_device_changed", (event) => {
      try {
        this.storage.save(event.device ?? null)
      } catch {
        deliver({source: "error", data: {code: "storage_unavailable"}})
      }
      changed()
    })
    listen("device_discovered", (device) => {
      this.devices.set(device.id, device)
      deliver({source: "device", data: device})
    })
    listen("glasses_session_changed", reset)
    listen("button_press", (data) => {
      if (this.observing) deliver({source: "button", data})
    })
    listen("touch_event", (data) => {
      if (this.observing) deliver({source: "touch", data})
    })
    listen("mic_pcm", (data) => {
      deliver({source: "pcm", data})
    })
    listen("mic_lc3", (data) => {
      deliver({source: "lc3", data})
    })
    listen("speaking_status", (data) => {
      deliver({source: "speaking", data})
    })
    listen("accel_event", (data) => deliver({source: "imu", data}))
    listen("battery_status", (data) => deliver({source: "battery", data}))
    listen("ota_status", (data) => deliver({source: "ota", data}))
    // Native events continue after command acknowledgement (button photos,
    // recording completion, stream reconnect/failure, external Wi-Fi changes).
    // Only suppress the matching promise echo; never discard the entire channel.
    const inbound = (input: Inbound) => {
      const data = input.data as unknown as {requestId?: string; status?: string}
      const key = `${input.source}:${data.requestId ?? data.status ?? ""}`
      if (this.pendingResponses.has(key)) return
      let event: EventBody
      try {
        event = mapped(input)
      } catch {
        deliver(input)
        return
      }
      const signature = eventSignature(event)
      const previous = this.responseEchoes.get(signature)
      if (previous !== undefined && Date.now() - previous < 1000) return
      deliver(input)
    }
    listen("photo_response", (data) => inbound({source: "photo", data}))
    listen("photo_status", (data) => deliver({source: "photoProgress", data}))
    listen("gallery_status", (data) => inbound({source: "gallery", data}))
    listen("video_recording_status", (data) => inbound({source: "video", data}))
    listen("stream_status", (data) => inbound({source: "stream", data}))
    listen("wifi_status_change", (data) => inbound({source: "wifi", data}))
    listen("hotspot_status_change", (data) => inbound({source: "hotspot", data}))
    listen("wifi_scan_result", (data) => inbound({source: "wifiNetworks", data}))
    listen("rgb_led_control_response", (data) => inbound({source: "led", data}))
    return () => {
      active = false
      for (const cleanup of cleanups) cleanup()
    }
  }
  simulateInput(): Result<EventBody> {
    if (this.state.device?.profile !== "aios.device.simulator")
      return {ok: false, error: platformError("aios.error.unsupported_capability")}
    if (this.state.connection.state !== "connected" || !this.state.connection.ready)
      return {ok: false, error: platformError("aios.error.not_ready")}
    if (!this.observing) return {ok: false, error: platformError("aios.error.permission_denied")}
    return {
      ok: true,
      value: mapped({
        source: "button",
        data: this.engine.simulatedButton(),
      }),
    }
  }
  async execute(command: Command): Promise<Result<EventBody[]>> {
    const lifetime = this.lifetime
    try {
      // A raw manifest URI carries no reviewed offer or recovery evidence.
      // Firmware installation is owned by the Host OTA coordinator, which checks
      // the current device/build and preserved baseline at explicit confirmation.
      if (command.name === "aios.ota.start")
        return {ok: false, error: platformError("aios.error.unsupported_operation", command.correlation_id)}
      const state = await this.snapshot()
      if (!this.running || lifetime !== this.lifetime)
        return {ok: false, error: platformError("aios.error.stale_session", command.correlation_id)}
      // Discovery permissions depend on the requested device, not a previously selected simulator.
      if (
        (command.name === "aios.discovery.start" && command.payload.profile !== "aios.device.simulator") ||
        (command.name === "aios.device.pair" && command.payload.device.profile !== "aios.device.simulator")
      )
        state.permissions = this.options.permissions()
      const plan = planCommand(command, {
        ...state,
        device_session: command.device_session,
        generation: command.generation,
        findDevice: (id) => this.devices.get(id),
      })
      if (!plan.ok) return plan
      const responseKeys = this.responseKeys(command)
      responseKeys.forEach((key) => this.pendingResponses.add(key))
      let events: EventBody[]
      try {
        events = await this.invoke(plan.value, command)
        const now = Date.now()
        for (const [key, time] of this.responseEchoes) if (now - time >= 1000) this.responseEchoes.delete(key)
        for (const event of events) this.responseEchoes.set(eventSignature(event), now)
        while (this.responseEchoes.size > 256) this.responseEchoes.delete(this.responseEchoes.keys().next().value!)
      } finally {
        responseKeys.forEach((key) => this.pendingResponses.delete(key))
      }
      const error = events.find((e) => e.name === "aios.error")
      if (error?.name === "aios.error")
        return {ok: false, error: {...error.payload, correlation_id: command.correlation_id}}
      return {ok: true, value: events}
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "stale_session")
        return {ok: false, error: platformError("aios.error.stale_session", command.correlation_id)}
      return {ok: false, error: mapNativeError(error, command.correlation_id)}
    }
  }
  private responseKeys(command: Command): string[] {
    switch (command.name) {
      case "aios.photo.capture":
        return [`photo:${command.correlation_id}`]
      case "aios.led.set":
        return [`led:${command.correlation_id}`]
      case "aios.video.start":
      case "aios.video.stop":
        return [`video:${command.payload.recording_id}`]
      case "aios.video.inspect":
        return [`video:${command.correlation_id}`]
      case "aios.stream.start":
        return ["stream:streaming"]
      case "aios.stream.stop":
        return ["stream:stopped"]
      default:
        return []
    }
  }
  private async invoke(plan: CommandPlan, command: Command): Promise<EventBody[]> {
    if (plan.kind === "gallery") {
      const assets = await this.engine.galleryOperation(plan.operation)
      return plan.operation === "list" ? [mapped({source: "galleryAssets", data: assets})] : []
    }
    if (plan.kind === "subscription") {
      this.observing = plan.enabled
      return []
    }
    if (plan.kind === "bridge-wire") {
      await this.engine.setSpeakerRoute(plan.payload.type === "enable_i2s")
      return []
    }
    switch (plan.method) {
      case "cancelConnectionAttempt":
        await this.engine.call("cancelConnectionAttempt", ...plan.args)
        return []
      case "showDashboard":
        await this.engine.call("showDashboard", ...plan.args)
        return []
      case "setScreenDisabled":
        await this.engine.call("setScreenDisabled", ...plan.args)
        return []
      case "setPreferredMic":
        await this.engine.call("setPreferredMic", ...plan.args)
        return []
      case "setVoiceActivityDetectionEnabled":
        await this.engine.call("setVoiceActivityDetectionEnabled", ...plan.args)
        return []
      case "setLoudnessGateEnabled":
        await this.engine.call("setLoudnessGateEnabled", ...plan.args)
        return []
      case "setOwnAppAudioPlaying":
        await this.engine.call("setOwnAppAudioPlaying", ...plan.args)
        return []
      case "setCameraFov":
        await this.engine.call("setCameraFov", ...plan.args)
        return []
      case "setCameraTuningConfig":
        await this.engine.call("setCameraTuningConfig", ...plan.args)
        return []
      case "warmUpCamera":
        await this.engine.call("warmUpCamera", ...plan.args)
        return []
      case "stopCameraWarmUp":
        await this.engine.call("stopCameraWarmUp", ...plan.args)
        return []
      case "setVideoRecordingDefaults":
        await this.engine.call("setVideoRecordingDefaults", ...plan.args)
        return []
      case "setMaxVideoRecordingDuration":
        await this.engine.call("setMaxVideoRecordingDuration", ...plan.args)
        return []
      case "setSystemTime":
        await this.engine.call("setSystemTime", ...plan.args)
        return []
      case "ping":
        await this.engine.call("ping", ...plan.args)
        return []
      case "getGlassesStatus": {
        const state = await this.engine.getGlassesStatus()
        return [
          mapped(
            command.name === "aios.link.inspect"
              ? {source: "link", data: state.connection}
              : command.name === "aios.ready.inspect"
              ? {source: "ready", data: state.connection}
              : {source: "status", data: state},
          ),
        ]
      }
      case "startScan": {
        if (plan.args[0] !== "Simulated Glasses") {
          // Preserve the D3 Host's bounded public SDK scan, including its native cancellation/timeout path.
          const devices = await this.engine.call("scan", plan.args[0], {timeoutMs: 8000})
          for (const device of devices) this.devices.set(device.id, device)
          return devices.map((device) => mapped({source: "device", data: device}))
        }
        await this.engine.call("startScan", ...plan.args)
        const device: NativeDevice = {id: "aios-simulated", model: "Simulated Glasses", name: "AIOS Simulator"}
        this.devices.set(device.id, device)
        return [mapped({source: "device", data: device})]
      }
      case "stopScan":
        await this.engine.call("stopScan")
        return []
      case "connect":
        this.reconnectEnabled = true
        await this.engine.call("connect", ...plan.args)
        this.save(await this.engine.call("getDefaultDevice"))
        break
      case "connectDefault":
        this.reconnectEnabled = true
        await this.engine.call("connectDefault", ...plan.args)
        break
      case "disconnect":
        this.reconnectEnabled = false
        await this.engine.call("disconnect")
        break
      case "forget":
        this.reconnectEnabled = false
        await this.engine.call("forget")
        this.save(null)
        this.devices.clear()
        break
      case "displayText":
        await this.engine.call("displayText", ...plan.args)
        return [mapped({source: "display", data: {simulated: this.state.device?.profile === "aios.device.simulator"}})]
      case "clearDisplay":
        await this.engine.call("clearDisplay")
        return [mapped({source: "display", data: {simulated: this.state.device?.profile === "aios.device.simulator"}})]
      case "setMicState":
        await this.engine.call("setMicState", ...plan.args)
        return []
      case "setGlassesMediaVolume":
        await this.engine.call("setGlassesMediaVolume", ...plan.args)
        return [mapped({source: "volume", data: await this.engine.call("getGlassesMediaVolume")})]
      case "requestPhoto":
        return [mapped({source: "photo", data: await this.engine.call("requestPhoto", ...plan.args)})]
      case "queryGalleryStatus":
        return [mapped({source: "gallery", data: await this.engine.call("queryGalleryStatus")})]
      case "setGalleryModeEnabled":
        await this.engine.call("setGalleryModeEnabled", ...plan.args)
        return [mapped({source: "gallery", data: await this.engine.call("queryGalleryStatus")})]
      case "startVideoRecording":
        return [mapped({source: "video", data: await this.engine.call("startVideoRecording", ...plan.args)})]
      case "stopVideoRecording":
        return [mapped({source: "video", data: await this.engine.call("stopVideoRecording", ...plan.args)})]
      case "queryVideoRecordingStatus":
        return [mapped({source: "video", data: await this.engine.call("queryVideoRecordingStatus", ...plan.args)})]
      case "startStream":
        return [mapped({source: "stream", data: await this.engine.call("startStream", ...plan.args)})]
      case "stopStream":
        return [mapped({source: "stream", data: await this.engine.call("stopStream")})]
      case "requestWifiScan":
        return [
          mapped({
            source: "wifiNetworks",
            data: {type: "wifi_scan_result", networks: await this.engine.call("requestWifiScan")},
          }),
        ]
      case "sendWifiCredentials":
        return [mapped({source: "wifi", data: await this.engine.call("sendWifiCredentials", ...plan.args)})]
      case "forgetWifiNetwork":
        return [mapped({source: "wifi", data: await this.engine.call("forgetWifiNetwork", ...plan.args)})]
      case "setHotspotState":
        return [mapped({source: "hotspot", data: await this.engine.call("setHotspotState", ...plan.args)})]
      case "rgbLedControl":
        return [mapped({source: "led", data: await this.engine.call("rgbLedControl", ...plan.args)})]
      case "requestVersionInfo":
        return [mapped({source: "version", data: await this.engine.call("requestVersionInfo")})]
      case "queryOtaStatus":
        return [mapped({source: "ota", data: await this.engine.call("queryOtaStatus")})]
      case "startOtaUpdate":
        throw {code: "permission_denied"} // Never bypass the reviewed Host OTA coordinator.
      case "setImuEnabled":
        await this.engine.call("setImuEnabled", ...plan.args)
        return []
      default:
        throw {code: "unsupported_device"}
    }
    return [mapped({source: "connection", data: (await this.engine.getGlassesStatus()).connection})]
  }
  private save(device: NativeDevice | null) {
    try {
      this.storage.save(device)
    } catch {
      throw {code: "storage_unavailable"}
    }
  }
}

export const unknownPermissions = () => createManifest().permissions
