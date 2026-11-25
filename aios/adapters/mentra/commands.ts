import {isAllowedEndpoint} from "../../platform/network-policy"
// Internal adapter for the pinned SDK; never exported by @aios/glass-contract.
import type {
  BluetoothSdkPublicModule,
  Device as NativeDevice,
  DeviceModel,
} from "../../../mobile/modules/bluetooth-sdk/src/BluetoothSdk.types"
import {
  COMMAND_CAPABILITIES,
  createCapabilityCatalog,
  decodeCommand,
  platformError,
  type Capability,
  type Command,
  type Connection,
  type Device,
  type Permission,
  type Result,
} from "../../packages/glass-contract/src/index.js"

type Method = {
  [K in keyof BluetoothSdkPublicModule]: BluetoothSdkPublicModule[K] extends (...args: never[]) => unknown ? K : never
}[keyof BluetoothSdkPublicModule]
export type SdkCall = {[K in Method]: {kind: "sdk"; method: K; args: Parameters<BluetoothSdkPublicModule[K]>}}[Method]
export type CommandPlan =
  | SdkCall
  | {kind: "gallery"; operation: "list" | "sync" | "cancel"}
  | {kind: "subscription"; enabled: boolean; events: readonly ["button_press", "touch_event"]}
  | {kind: "bridge-wire"; payload: {type: "enable_i2s" | "disable_i2s"}}

export interface AdapterContext {
  device_session: string
  generation: number
  capabilities: Capability[]
  permissions: Permission[]
  connection: Connection
  /** Retain the complete scan record privately; do not reconstruct pairing data from an AIOS device. */
  findDevice: (id: string) => NativeDevice | undefined
}

export function profileModel(profile: Device["profile"]): DeviceModel | undefined {
  return profile === "aios.device.simulator"
    ? "Simulated Glasses"
    : profile === "aios.device.camera-audio-reference"
    ? "Mentra Live"
    : undefined
}

const disconnectedCommands = new Set<Command["name"]>([
  "aios.link.inspect",
  "aios.ready.inspect",
  "aios.discovery.start",
  "aios.discovery.stop",
  "aios.device.pair",
  "aios.device.reconnect",
  "aios.device.disconnect",
  "aios.device.cancel",
  "aios.device.forget",
  "aios.status.inspect",
  "aios.gallery.list",
  "aios.gallery.cancel",
])

/** Produces a checked plan only. D5 owns execution, lifecycle and native subscription cleanup. */
export function planCommand(input: unknown, context: AdapterContext): Result<CommandPlan> {
  const parsed = decodeCommand(input)
  if (!parsed.ok) return parsed
  const c = parsed.value
  const capability = COMMAND_CAPABILITIES[c.name]
  const fail = (code: Parameters<typeof platformError>[0]): Result<CommandPlan> => ({
    ok: false,
    error: {...platformError(code, c.correlation_id), capability},
  })
  if (c.device_session !== context.device_session || c.generation !== context.generation)
    return fail("aios.error.stale_session")
  const declared = context.capabilities.find((item) => item.id === capability)
  if (!declared || declared.declaration !== "supported") return fail("aios.error.unsupported_capability")
  // Required permission identities come from the contract, not a vendor-supplied list.
  const required = requiredPermissions(capability)
  if (
    required.some((id) => {
      const grants = context.permissions.filter((p) => p.id === id && p.scope === "host")
      return grants.length !== 1 || grants[0].state !== "granted"
    })
  )
    return fail("aios.error.permission_denied")
  if (!disconnectedCommands.has(c.name)) {
    if (context.connection.state !== "connected") return fail("aios.error.not_connected")
    if (!context.connection.ready || declared.availability !== "available") return fail("aios.error.not_ready")
  }
  const ok = (value: CommandPlan): Result<CommandPlan> => ({ok: true, value})
  const requestId = c.correlation_id
  if (["aios.photo.capture", "aios.video.inspect", "aios.stream.start", "aios.led.set"].includes(c.name) && !requestId)
    return fail("aios.error.invalid_payload")
  switch (c.name) {
    case "aios.device.cancel":
      return ok({kind: "sdk", method: "cancelConnectionAttempt", args: []})
    case "aios.display.dashboard":
      return ok({kind: "sdk", method: "showDashboard", args: []})
    case "aios.display.enabled":
      return ok({kind: "sdk", method: "setScreenDisabled", args: [!c.payload.enabled]})
    case "aios.microphone.preferred":
      return ok({
        kind: "sdk",
        method: "setPreferredMic",
        args: [c.payload.source === "host" ? "phone" : c.payload.source === "device" ? "glasses" : c.payload.source],
      })
    case "aios.microphone.vad":
      return ok({kind: "sdk", method: "setVoiceActivityDetectionEnabled", args: [c.payload.enabled]})
    case "aios.microphone.loudness":
      return ok({kind: "sdk", method: "setLoudnessGateEnabled", args: [c.payload.enabled]})
    case "aios.speaker.playback-state":
      return ok({kind: "sdk", method: "setOwnAppAudioPlaying", args: [c.payload.playing]})
    case "aios.photo.field-of-view":
      return ok({
        kind: "sdk",
        method: "setCameraFov",
        args: [{fov: c.payload.degrees, roiPosition: c.payload.vertical}],
      })
    case "aios.photo.tuning":
      return ok({kind: "sdk", method: "setCameraTuningConfig", args: [c.payload.noise_reduction, c.payload.gain]})
    case "aios.photo.warmup":
      return ok({
        kind: "sdk",
        method: "warmUpCamera",
        args: [{requestId: c.payload.request_id, size: c.payload.size, durationMs: c.payload.duration_ms}],
      })
    case "aios.photo.warmup-stop":
      return ok({kind: "sdk", method: "stopCameraWarmUp", args: [c.payload.request_id]})
    case "aios.video.defaults":
      return ok({
        kind: "sdk",
        method: "setVideoRecordingDefaults",
        args: [{width: c.payload.width, height: c.payload.height, fps: c.payload.fps}],
      })
    case "aios.video.duration":
      return ok({kind: "sdk", method: "setMaxVideoRecordingDuration", args: [c.payload.minutes]})
    case "aios.status.clock":
      return ok({kind: "sdk", method: "setSystemTime", args: [c.payload.timestamp_ms]})
    case "aios.status.ping":
      return ok({kind: "sdk", method: "ping", args: []})
    case "aios.link.inspect":
    case "aios.ready.inspect":
    case "aios.status.inspect":
      return ok({kind: "sdk", method: "getGlassesStatus", args: []})
    case "aios.discovery.start": {
      const model = profileModel(c.payload.profile)
      return model ? ok({kind: "sdk", method: "startScan", args: [model]}) : fail("aios.error.unsupported_capability")
    }
    case "aios.discovery.stop":
      return ok({kind: "sdk", method: "stopScan", args: []})
    case "aios.device.pair": {
      const device = context.findDevice(c.payload.device.id)
      if (!device || device.model !== profileModel(c.payload.device.profile)) return fail("aios.error.invalid_payload")
      return ok({kind: "sdk", method: "connect", args: [device, {saveAsDefault: true}]})
    }
    case "aios.device.reconnect":
      return ok({kind: "sdk", method: "connectDefault", args: []})
    case "aios.device.disconnect":
      return ok({kind: "sdk", method: "disconnect", args: []})
    case "aios.device.forget":
      return ok({kind: "sdk", method: "forget", args: []})
    case "aios.input.observe":
      return ok({kind: "subscription", enabled: c.payload.enabled, events: ["button_press", "touch_event"]})
    case "aios.display.present":
      return ok({
        kind: "sdk",
        method: "displayText",
        args: [c.payload.text, c.payload.x, c.payload.y, c.payload.font_size],
      })
    case "aios.display.clear":
      return ok({kind: "sdk", method: "clearDisplay", args: []})
    case "aios.microphone.configure":
      return ok({
        kind: "sdk",
        method: "setMicState",
        args: [c.payload.enabled, c.payload.source === "device", false, c.payload.encoding === "lc3"],
      })
    // Native MentraBluetoothSdk.kt validates 0..15; the upstream TS comment incorrectly says 0..5.
    case "aios.speaker.volume":
      return ok({kind: "sdk", method: "setGlassesMediaVolume", args: [Math.round(c.payload.level * 15)]})
    // I2SAudioCommandHandler supports route control. It does not expose file playback over this wire.
    case "aios.speaker.route":
      return ok({kind: "bridge-wire", payload: {type: c.payload.enabled ? "enable_i2s" : "disable_i2s"}})
    case "aios.photo.capture":
      return ok({
        kind: "sdk",
        method: "requestPhoto",
        args: [
          {
            requestId: requestId!,
            appId: "aios.glass.platform",
            size: c.payload.size,
            save: c.payload.save,
            sound: c.payload.sound,
            compress: c.payload.compression,
            transferMethod: c.payload.transfer ?? "ble",
            ...(c.payload.mode !== undefined ? {mode: c.payload.mode} : {}),
            ...(c.payload.exposure_ns !== undefined ? {exposureTimeNs: c.payload.exposure_ns} : {}),
            ...(c.payload.iso !== undefined ? {iso: c.payload.iso} : {}),
            ...(c.payload.exposure_divisor !== undefined ? {aeExposureDivisor: c.payload.exposure_divisor} : {}),
            ...(c.payload.iso_cap !== undefined ? {isoCap: c.payload.iso_cap} : {}),
            ...(c.payload.noise_reduction !== undefined ? {noiseReduction: c.payload.noise_reduction} : {}),
            ...(c.payload.edge_enhancement !== undefined ? {edgeEnhancement: c.payload.edge_enhancement} : {}),
            ...(c.payload.zsl !== undefined ? {zsl: c.payload.zsl} : {}),
            ...(c.payload.mfnr !== undefined ? {mfnr: c.payload.mfnr} : {}),
            ...(c.payload.digital_gain !== undefined ? {ispDigitalGain: c.payload.digital_gain} : {}),
            ...(c.payload.analog_gain !== undefined ? {ispAnalogGain: c.payload.analog_gain} : {}),
            webhookUrl: null,
            authToken: null,
          },
        ],
      })
    case "aios.gallery.list":
      return ok({kind: "gallery", operation: "list"})
    case "aios.gallery.sync":
      return ok({kind: "gallery", operation: "sync"})
    case "aios.gallery.cancel":
      return ok({kind: "gallery", operation: "cancel"})
    case "aios.gallery.inspect":
      return ok({kind: "sdk", method: "queryGalleryStatus", args: []})
    case "aios.gallery.configure":
      return ok({kind: "sdk", method: "setGalleryModeEnabled", args: [c.payload.enabled]})
    case "aios.video.start":
      return ok({
        kind: "sdk",
        method: "startVideoRecording",
        args: [
          c.payload.recording_id,
          c.payload.save,
          c.payload.sound,
          {width: c.payload.width, height: c.payload.height, fps: c.payload.fps},
        ],
      })
    case "aios.video.stop":
      return ok({kind: "sdk", method: "stopVideoRecording", args: [c.payload.recording_id]})
    case "aios.video.inspect":
      return ok({kind: "sdk", method: "queryVideoRecordingStatus", args: [requestId!]})
    case "aios.stream.start":
      if (!isAllowedEndpoint(c.payload.destination)) return fail("aios.error.invalid_payload")
      return ok({
        kind: "sdk",
        method: "startStream",
        args: [
          {
            streamId: requestId!,
            streamUrl: c.payload.destination,
            captureAudio: c.payload.capture_audio,
            video: {width: c.payload.width, height: c.payload.height, fps: c.payload.fps},
          },
        ],
      })
    case "aios.stream.stop":
      return ok({kind: "sdk", method: "stopStream", args: []})
    case "aios.wifi.scan":
      return ok({kind: "sdk", method: "requestWifiScan", args: []})
    case "aios.wifi.connect":
      return ok({kind: "sdk", method: "sendWifiCredentials", args: [c.payload.ssid, c.payload.password]})
    case "aios.wifi.forget":
      return ok({kind: "sdk", method: "forgetWifiNetwork", args: [c.payload.ssid]})
    case "aios.wifi.hotspot":
      return ok({kind: "sdk", method: "setHotspotState", args: [c.payload.enabled]})
    case "aios.led.set":
      return ok({
        kind: "sdk",
        method: "rgbLedControl",
        args: [
          requestId!,
          "aios.glass.platform",
          c.payload.enabled ? "on" : "off",
          c.payload.color,
          c.payload.on_ms,
          c.payload.off_ms,
          c.payload.repetitions,
        ],
      })
    case "aios.version.inspect":
      return ok({kind: "sdk", method: "requestVersionInfo", args: []})
    case "aios.ota.inspect":
      return ok({kind: "sdk", method: "queryOtaStatus", args: []})
    case "aios.ota.start":
      if (!isAllowedEndpoint(c.payload.manifest_uri)) return fail("aios.error.invalid_payload")
      return ok({kind: "sdk", method: "startOtaUpdate", args: [c.payload.manifest_uri]})
    case "aios.imu.configure":
      return ok({kind: "sdk", method: "setImuEnabled", args: [c.payload.enabled]})
    default: {
      const exhaustive: never = c
      return exhaustive
    }
  }
}

function requiredPermissions(id: Capability["id"]): Permission["id"][] {
  return createCapabilityCatalog().find((c) => c.id === id)!.permissions
}
