import type {GalleryAsset} from "../../../mobile/modules/engine/src/services/DeviceGallery"
import type {StreamStatusUpdate} from "../../../mobile/modules/engine/src/services/PhoneStreamCoordinatorCore"
import type {
  AccelEvent,
  BatteryStatusEvent,
  ButtonPressEvent,
  Device as NativeDevice,
  GalleryStatusEvent,
  GlassesConnectionStatus,
  GlassesMediaVolumeGetResult,
  HotspotStatusChangeEvent,
  MicLc3Event,
  MicPcmEvent,
  OtaStatusEvent,
  PhotoResponseEvent,
  PhotoStatusEvent,
  PublicGlassesStatus,
  RgbLedControlResponseEvent,
  SpeakingStatusEvent,
  StreamStatusEvent,
  TouchEvent,
  VersionInfoResult,
  VideoRecordingStatusEvent,
  WifiScanResultEvent,
  WifiStatusChangeEvent,
} from "../../../mobile/modules/bluetooth-sdk/src/BluetoothSdk.types"
import {
  ConnectionSchema,
  DeviceSchema,
  decodeEvent,
  platformError,
  type Connection,
  type Device,
  type ErrorCode,
  type Event,
  type Header,
  type PlatformError,
  type Result,
} from "../../packages/glass-contract/src/index.js"

const errorCodes: Record<string, ErrorCode> = {
  cancelled: "aios.error.cancelled",
  invalid_argument: "aios.error.invalid_payload",
  stream_already_active: "aios.error.busy",
  recording_in_progress: "aios.error.busy",
  photo_timeout: "aios.error.timeout",
  photo_request_failed: "aios.error.transport",
  bluetooth_permission_denied: "aios.error.permission_denied",
  permission_denied: "aios.error.permission_denied",
  bluetooth_unsupported: "aios.error.unsupported_capability",
  unsupported_device: "aios.error.unsupported_capability",
  bluetooth_powered_off: "aios.error.not_connected",
  glasses_not_connected: "aios.error.not_connected",
  glasses_not_ready: "aios.error.not_ready",
  service_unavailable: "aios.error.not_ready",
  camera_busy: "aios.error.busy",
  already_recording: "aios.error.busy",
  request_timeout: "aios.error.timeout",
  connect_timeout: "aios.error.timeout",
  camera_warm_up_cancelled: "aios.error.cancelled",
  connection_cancelled: "aios.error.cancelled",
  battery_low: "aios.error.low_power",
  storage_unavailable: "aios.error.storage",
  integrity_failed: "aios.error.integrity",
  invalid_request: "aios.error.invalid_payload",
  invalid_ota_url: "aios.error.invalid_payload",
  invalid_ota_manifest: "aios.error.invalid_payload",
  json_error: "aios.error.invalid_payload",
  request_id_mismatch: "aios.error.invalid_payload",
  connected_to_other_network: "aios.error.transport",
  ota_manifest_request_failed: "aios.error.transport",
}

export function mapNativeError(error: unknown, correlation_id: string | null = null): PlatformError {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code.toLowerCase()
      : ""
  return platformError(Object.hasOwn(errorCodes, code) ? errorCodes[code] : "aios.error.internal", correlation_id)
}

export function mapConnection(value: GlassesConnectionStatus): Connection {
  if (value.state === "connected") return ConnectionSchema.parse({state: "connected", ready: value.fullyBooted})
  return ConnectionSchema.parse({
    state: value.state === "scanning" ? "discovering" : value.state === "bonding" ? "pairing" : value.state,
  })
}

export function mapDevice(value: NativeDevice): Device {
  return DeviceSchema.parse({
    id: value.id,
    name: value.name,
    profile:
      value.model === "Mentra Live"
        ? "aios.device.camera-audio-reference"
        : value.model === "Simulated Glasses"
        ? "aios.device.simulator"
        : "aios.device.unknown",
  })
}

type Body = {name: Event["name"]; payload: unknown}
const body = (name: Event["name"], payload: unknown): Body => ({name, payload})
const failure = (code?: string): Body => body("aios.error", mapNativeError({code}))
function battery(level: number) {
  if (!Number.isFinite(level)) throw new Error("Invalid battery value")
  return level >= 0 && level <= 100 ? level : null
}

/** No Node, model, cloud or native module dependency is loaded by this adapter. */
function base64(buffer: ArrayBuffer): string {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > 786432) throw new Error("Invalid audio frame")
  const bytes = new Uint8Array(buffer)
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  let value = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i],
      b = bytes[i + 1] ?? 0,
      c = bytes[i + 2] ?? 0
    value +=
      alphabet[a >> 2] +
      alphabet[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < bytes.length ? alphabet[c & 63] : "=")
  }
  return value
}

const handlers = {
  link: (v: GlassesConnectionStatus) => body("aios.link.state", {connected: mapConnection(v).state === "connected"}),
  ready: (v: GlassesConnectionStatus) => {
    const connection = mapConnection(v)
    return body("aios.ready.state", {ready: connection.state === "connected" && connection.ready})
  },
  device: (v: NativeDevice) => body("aios.device.discovered", mapDevice(v)),
  connection: (v: GlassesConnectionStatus) => body("aios.connection.state", mapConnection(v)),
  button: (v: ButtonPressEvent & {simulated?: boolean}) =>
    body("aios.input.action", {
      kind: "aios.semantic-action",
      action: v.pressType === "short" ? "activate" : v.pressType === "long" ? "hold" : "unknown",
      control_id: v.buttonId,
      source: "button",
      simulated: v.simulated ?? false,
      source_timestamp: v.timestamp,
    }),
  // Gesture names differ by model; unknown gestures are never promoted to an actionable command.
  touch: (v: TouchEvent & {simulated?: boolean}) =>
    body("aios.input.action", {
      kind: "aios.semantic-action",
      action: "unknown",
      control_id: v.gestureName,
      source: "touch",
      simulated: v.simulated ?? false,
      source_timestamp: v.timestamp,
    }),
  display: (v: {simulated: boolean}) => body("aios.display.accepted", {delivery: "accepted", simulated: v.simulated}),
  pcm: (v: MicPcmEvent) =>
    body("aios.microphone.frame", {
      kind: "aios.media.audio-frame",
      encoding: v.encoding,
      data_base64: base64(v.pcm),
      sample_rate_hz: v.sampleRate,
      channels: v.channels,
      bits_per_sample: v.bitsPerSample,
    }),
  lc3: (v: MicLc3Event) =>
    body("aios.microphone.frame", {
      kind: "aios.media.audio-frame",
      encoding: v.encoding,
      data_base64: base64(v.lc3),
      sample_rate_hz: v.sampleRate,
      channels: v.channels,
      frame_duration_ms: v.frameDurationMs,
    }),
  speaking: (v: SpeakingStatusEvent) =>
    body("aios.microphone.speaking", {speaking: v.speaking, source_timestamp: v.timestamp}),
  // SDK forwards the opaque firmware status code. This event reports a value, not successful application of a set request.
  volume: (v: GlassesMediaVolumeGetResult) => {
    if (!Number.isInteger(v.level) || !Number.isInteger(v.statusCode) || v.statusCode < 0)
      throw new Error("Invalid volume report")
    return body("aios.speaker.volume", {level: v.level / 15, confirmation: "reported"})
  },
  photo: (v: PhotoResponseEvent) => {
    if (v.state === "error") return failure(v.errorCode)
    if (v.state !== "success") throw new Error("Invalid photo verdict")
    if (!v.photoUrl) return body("aios.photo.progress", {state: "captured"})
    return body("aios.photo.result", {
      kind: "aios.media.reference",
      id: v.requestId,
      mime_type: v.contentType ?? "image/jpeg",
      uri: v.photoUrl,
      bytes: v.fileSizeBytes,
    })
  },
  photoProgress: (v: PhotoStatusEvent) => {
    if (v.status === "failed") return failure(v.errorCode)
    const states: Record<string, string> = {
      accepted: "queued",
      queued: "queued",
      configuring: "capturing",
      capturing: "capturing",
      captured: "captured",
      compressing: "captured",
      ble_fallback_compression: "captured",
      uploading: "transferring",
      uploaded: "complete",
      ready_for_transfer: "captured",
      transferring: "transferring",
    }
    return body("aios.photo.progress", {state: Object.hasOwn(states, v.status) ? states[v.status] : "unknown"})
  },
  gallery: (v: GalleryStatusEvent) =>
    body("aios.gallery.state", {
      photos: v.photos,
      videos: v.videos,
      total: v.total,
      bytes: v.totalSize,
      camera_busy: v.cameraBusy,
    }),
  video: (v: VideoRecordingStatusEvent) => {
    if (!v.success) return failure(v.status)
    const state =
      v.status === "recording_started" || v.data?.recording === true
        ? "recording"
        : v.status === "recording_stopped" || v.status === "not_recording" || v.data?.recording === false
        ? "stopped"
        : "unknown"
    return body("aios.video.state", {state, recording_id: v.requestId, duration_ms: v.data?.duration_ms})
  },
  galleryAssets: (assets: GalleryAsset[]) =>
    body("aios.gallery.assets", {
      assets: assets.map((asset) => ({
        kind: "aios.media.reference",
        id: asset.name,
        uri: asset.filePath.startsWith("file:") ? asset.filePath : `file://${asset.filePath}`,
        mime_type: asset.mime_type,
        bytes: asset.size,
        duration_ms: asset.duration,
      })),
    }),
  streamCoordinator: (v: StreamStatusUpdate) => {
    if (v.status === "error") return body("aios.error", platformError("aios.error.transport"))
    const state = v.status === "suspended" ? "suspended" : v.status === "resumed" ? "streaming" : v.status
    return body("aios.stream.state", {state})
  },
  stream: (v: StreamStatusEvent) => {
    if (v.status === "error" || v.status === "reconnect_failed")
      return body("aios.error", platformError("aios.error.transport"))
    return body("aios.stream.state", {
      state: v.status === "initializing" ? "starting" : v.status === "reconnected" ? "streaming" : v.status,
      attempt: "attempt" in v ? v.attempt : undefined,
    })
  },
  wifi: (v: WifiStatusChangeEvent) => {
    if (v.error) return failure(v.error)
    if (v.state !== "connected" && v.state !== "disconnected") throw new Error("Invalid Wi-Fi state")
    return body("aios.wifi.state", {
      connected: v.state === "connected",
      ssid: v.state === "connected" ? v.ssid : undefined,
    })
  },
  wifiNetworks: (v: WifiScanResultEvent) =>
    body("aios.wifi.networks", {networks: v.networks.map((n) => ({ssid: n.ssid, signal_dbm: n.signalStrength}))}),
  hotspot: (v: HotspotStatusChangeEvent) => {
    if (v.state !== "enabled" && v.state !== "disabled") throw new Error("Invalid hotspot state")
    return body("aios.wifi.hotspot", {enabled: v.state === "enabled", ssid: v.state === "enabled" ? v.ssid : undefined})
  },
  led: (v: RgbLedControlResponseEvent) => {
    if (v.state === "error") return failure(v.errorCode)
    if (v.state !== "success") throw new Error("Invalid light verdict")
    return body("aios.led.accepted", {accepted: true})
  },
  battery: (v: BatteryStatusEvent) => body("aios.status.battery", {percent: battery(v.level), charging: v.charging}),
  status: (v: Pick<PublicGlassesStatus, "connection" | "batteryLevel" | "charging" | "signalStrength">) =>
    body("aios.status.snapshot", {
      connection: mapConnection(v.connection),
      battery_percent: battery(v.batteryLevel),
      charging: v.charging,
      signal_dbm: Number.isFinite(v.signalStrength) && v.signalStrength < 0 ? v.signalStrength : null,
    }),
  version: (v: VersionInfoResult) =>
    body("aios.version.state", {
      os_version: v.androidVersion,
      bridge_version: v.appVersion,
      radio_version: v.besFirmwareVersion,
      processor_version: v.mtkFirmwareVersion,
      build: v.buildNumber,
    }),
  ota: (v: OtaStatusEvent) => {
    const components = {apk: "application", mtk: "processor", bes: "radio"}
    const states = {
      in_progress: "running",
      step_complete: "step-complete",
      complete: "complete",
      failed: "failed",
      idle: "idle",
    }
    return body("aios.ota.state", {
      update_session: v.session_id,
      component: components[v.step_type],
      phase: v.phase,
      progress: v.overall_percent,
      state: states[v.status],
    })
  },
  imu: (v: AccelEvent) =>
    body("aios.imu.sample", {x: v.x, y: v.y, z: v.z, unit: "unknown", source_timestamp: v.timestamp}),
  error: (v: unknown) => body("aios.error", mapNativeError(v)),
} as const

export type Inbound = {
  [K in keyof typeof handlers]: {source: K; data: Parameters<(typeof handlers)[K]>[0]}
}[keyof typeof handlers]

/** Header is bound to the source subscription's generation; a device clock cannot replace it. */
export function mapInbound(input: Inbound, header: Header): Result<Event> {
  if (!Object.hasOwn(handlers, input.source))
    return {ok: false, error: platformError("aios.error.unsupported_operation", header.correlation_id)}
  try {
    const mapped = handlers[input.source](input.data as never)
    if (mapped.name === "aios.error")
      mapped.payload = {...(mapped.payload as PlatformError), correlation_id: header.correlation_id}
    return decodeEvent({...header, kind: "aios.event", ...mapped})
  } catch {
    return {ok: false, error: platformError("aios.error.invalid_payload", header.correlation_id)}
  }
}
