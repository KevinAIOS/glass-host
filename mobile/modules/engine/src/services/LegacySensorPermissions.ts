import {MiniappRequestType as Request} from "../../../miniapp/src/protocol"
import {requestPermissions, streamPermissions} from "./MiniappPermissionPolicy"
const sensors = (permissions: string[]) => permissions.filter(p => ["CAMERA", "MICROPHONE", "LOCATION", "BACKGROUND_LOCATION"].includes(p))
/** Perception already authorizes at its own sample boundary. */
export function legacyRequestPermissions(payload: Record<string, unknown>): string[] {
  if (String(payload.type).startsWith("aios_perception_")) return []
  if (payload.type === Request.SUBSCRIBE) {
    const subscriptions = payload.subscriptions ?? payload.streams
    if (!Array.isArray(subscriptions)) return [] // The existing request validator rejects malformed lists.
    // Perception opens/authorizes its owner-bound stream and checks every sample.
    // Keep the SDK subscription path consistent with standalone subscribe and
    // delivery; the separate local manifest/user permission check still applies.
    return [...new Set(subscriptions.flatMap(sub => {
      const stream = typeof sub === "string" ? sub : sub && typeof sub === "object" ? sub.stream : undefined
      return typeof stream === "string" ? legacyStreamPermissions(stream) : []
    }))]
  }
  if (payload.type === Request.NAVIGATION_STOP) return []
  if (payload.type === Request.VIDEO_RECORDING_STOP) return payload.uploadUrl ? ["CAMERA", "MICROPHONE"] : []
  return sensors(requestPermissions(payload))
}
export function legacyResultPermissions(payload: Record<string, unknown>): string[] {
  if (payload.type === Request.VIDEO_RECORDING_STOP) return ["CAMERA", "MICROPHONE"]
  return legacyRequestPermissions(payload)
}
export function legacyStreamPermissions(stream: string): string[] {
  return stream.startsWith("aios_perception_") ? [] : sensors(streamPermissions(stream))
}
