import {MiniappRequestType as Request} from "../../../miniapp/src/protocol"

export interface PermissionManifest {
  version?: string
  permissions?: readonly unknown[]
}

export const APP_PERMISSIONS = [
  "MICROPHONE",
  "CAMERA",
  "LOCATION",
  "BACKGROUND_LOCATION",
  "READ_NOTIFICATIONS",
  "POST_NOTIFICATIONS",
  "CALENDAR",
] as const
export type AppPermission = (typeof APP_PERMISSIONS)[number]

export function declaredPermissions(manifest?: PermissionManifest): string[] {
  return [
    ...new Set(
      (manifest?.permissions ?? []).flatMap((value) => {
        const type =
          typeof value === "string" ? value : value && typeof value === "object" && "type" in value ? value.type : null
        return typeof type === "string" ? [type.toUpperCase()] : []
      }),
    ),
  ]
}

export function streamPermissions(stream: string): string[] {
  if (stream === "*" || stream.includes("*")) return [...APP_PERMISSIONS]
  if (["audio_chunk", "audio_chunk:lc3", "mic_health", "vad"].includes(stream) || /^(transcription|translation)/.test(stream)) return ["MICROPHONE"]
  if (
    ["location_stream", "location_update", "heading_update", "navigation_update", "navigation_route"].includes(stream)
  )
    return ["LOCATION"]
  if (stream === "phone_notification" || stream === "phone_notification_dismissed") return ["READ_NOTIFICATIONS"]
  if (stream === "photo_taken") return ["CAMERA"]
  // AIOS perception chunk feeds are named after their stream id: str_video_… / str_audio_….
  if (stream.startsWith("aios_perception_chunk:str_video")) return ["CAMERA"]
  if (stream.startsWith("aios_perception_chunk:str_audio")) return ["MICROPHONE"]
  return []
}

/** Permission requirements at the shared native/WebView request boundary. Cleanup remains permitted. */
export function requestPermissions(payload: Record<string, unknown>): string[] {
  const type = payload.type
  if (type === Request.AIOS_PERCEPTION_PROGRAM_REPORT) return ["CAMERA"]
  if (type === Request.SUBSCRIBE) {
    const subscriptions = payload.subscriptions ?? payload.streams
    if (!Array.isArray(subscriptions)) return [] // Existing argument validator rejects malformed requests.
    return [
      ...new Set(
        subscriptions.flatMap((sub) => {
          const stream = typeof sub === "string" ? sub : sub && typeof sub === "object" ? sub.stream : null
          return typeof stream === "string" ? streamPermissions(stream) : []
        }),
      ),
    ]
  }
  if (typeof type !== "string") return []
  if (type === Request.LOCATION_POLL || type.startsWith("miniapp_navigation_")) return ["LOCATION"]
  if (type === Request.CALENDAR_LIST_EVENTS) return ["CALENDAR"]
  if (
    [Request.MIC_SET_VAD_ENABLED, Request.MIC_SET_LOUDNESS_GATE_ENABLED, Request.TRANSCRIPTION_CONFIG].includes(
      type as Request,
    )
  )
    return ["MICROPHONE"]
  if ([Request.PHOTO, Request.PHOTO_READ, Request.CAMERA_FOV, Request.CAMERA_WARM_UP, Request.SCAN_QR].includes(type as Request))
    return ["CAMERA"]
  if (type === Request.VIDEO_RECORDING_START) return ["CAMERA", "MICROPHONE"]
  if (type === Request.AIOS_PERCEPTION_STREAM_START) {
    const source = payload.request && typeof payload.request === "object" ? (payload.request as {source?: unknown}).source : undefined
    return source === "video" ? ["CAMERA"] : source === "audio" ? ["MICROPHONE"] : ["CAMERA", "MICROPHONE"]
  }
  if (type === Request.STREAM_START || type === Request.MANAGED_STREAM_START)
    return payload.captureAudio === false ? ["CAMERA"] : ["CAMERA", "MICROPHONE"]
  if (
    [
      Request.MEETING_JOIN,
      Request.MEETING_SET_MUTED,
      Request.MEETING_UPDATE_VIDEO_SOURCE,
      Request.MEETING_GET_STATE,
    ].includes(type as Request)
  )
    return ["CAMERA", "MICROPHONE"]
  return []
}

export function missingPermissions(required: readonly string[], granted: readonly string[]): string[] {
  return required.filter((permission) => !granted.includes(permission))
}
