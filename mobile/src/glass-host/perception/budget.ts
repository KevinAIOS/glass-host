/**
 * Permission and power budget for perception subscribers. Pure functions: the
 * bus and the miniapp adapter ask, this file answers, nothing here touches a
 * device.
 */
import {VIDEO_FPS, VIDEO_RESOLUTIONS, type VideoFps, type VideoResolution} from "./sampling"

export type SubscriberKind = "miniapp" | "runtime" | "system"

export type VideoBudgetRequest = {fps?: VideoFps; max_resolution?: VideoResolution; keep_latest?: number}
export type VideoBudget = {fps: VideoFps; max_resolution: VideoResolution; keep_latest: number; adjustments: string[]}

export type PowerState = "normal" | "reduced" | "suspended"

/** First version, all tunable. Glasses battery drives the power state. */
export const POWER_LIMITS = {reducedBelowPercent: 20, suspendedBelowPercent: 8} as const

/** Ceilings per subscriber kind; the device ceiling is applied on top. */
export const KIND_LIMITS: Record<SubscriberKind, {fps: VideoFps; max_resolution: VideoResolution}> = {
  // Code Experiences take a segment of reality (record, forward to the developer); the device ceiling still applies.
  miniapp: {fps: 15, max_resolution: "720p"},
  runtime: {fps: 7, max_resolution: "540p"},
  system: {fps: 15, max_resolution: "720p"},
}

export type DeviceLimits = {fps: VideoFps; max_resolution: VideoResolution}

export function powerState(glassesBatteryPercent: number | null | undefined): PowerState {
  if (typeof glassesBatteryPercent !== "number") return "normal"
  if (glassesBatteryPercent < POWER_LIMITS.suspendedBelowPercent) return "suspended"
  if (glassesBatteryPercent < POWER_LIMITS.reducedBelowPercent) return "reduced"
  return "normal"
}

const lowerFps = (fps: VideoFps, ceiling: VideoFps): VideoFps => (fps <= ceiling ? fps : [...VIDEO_FPS].reverse().find(v => v <= ceiling) ?? 1)
const halveFps = (fps: VideoFps): VideoFps => [...VIDEO_FPS].reverse().find(v => v <= fps / 2) ?? 1
const rank = (r: VideoResolution) => VIDEO_RESOLUTIONS.indexOf(r)
const lowerResolution = (r: VideoResolution, ceiling: VideoResolution): VideoResolution => (rank(r) <= rank(ceiling) ? r : ceiling)

/**
 * Clamp a video request to what this subscriber may have right now. The result
 * is what actually takes effect and is reported back honestly; `adjustments`
 * says why it differs from the request.
 */
export function clampVideo(request: VideoBudgetRequest, context: {kind: SubscriberKind; device: DeviceLimits; power?: PowerState}): VideoBudget {
  const adjustments: string[] = []
  let fps: VideoFps = request.fps ?? 2
  let resolution: VideoResolution = request.max_resolution ?? "540p"
  const keep = Math.min(8, Math.max(1, Math.trunc(request.keep_latest ?? 1)))
  if (keep !== (request.keep_latest ?? 1)) adjustments.push("keep_latest clamped to 1..8")
  const kind = KIND_LIMITS[context.kind]
  if (fps > kind.fps) {fps = lowerFps(fps, kind.fps); adjustments.push(`fps limited to ${fps} for ${context.kind} subscribers`)}
  if (rank(resolution) > rank(kind.max_resolution)) {resolution = lowerResolution(resolution, kind.max_resolution); adjustments.push(`resolution limited to ${resolution} for ${context.kind} subscribers`)}
  if (fps > context.device.fps) {fps = lowerFps(fps, context.device.fps); adjustments.push(`fps limited to ${fps} by the device`)}
  if (rank(resolution) > rank(context.device.max_resolution)) {resolution = lowerResolution(resolution, context.device.max_resolution); adjustments.push(`resolution limited to ${resolution} by the device`)}
  if (context.power === "reduced") {const next = halveFps(fps); if (next !== fps) {fps = next; adjustments.push(`fps halved to ${fps}: glasses battery low`)}}
  return {fps, max_resolution: resolution, keep_latest: keep, adjustments}
}

/** Contract permission names → the miniapp manifest permission this Host already enforces. */
export const CONTRACT_PERMISSION_TO_MANIFEST: Record<string, string | null> = {
  "aios.permission.camera": "CAMERA",
  "aios.permission.microphone": "MICROPHONE",
  "aios.permission.location": "LOCATION",
  "aios.permission.location_coarse": "LOCATION",
  "aios.permission.calendar": "CALENDAR",
  // No manifest permission exists yet; treated as never granted (contract issue #4).
  "aios.permission.phone_state": "aios.permission.phone_state",
  "aios.permission.motion": "aios.permission.motion",
  // Device status needs no consent.
  "aios.permission.status": null,
}

/** Which contract permissions are missing, given the manifest permissions the user granted. */
export function missingContractPermissions(required: readonly string[], grantedManifest: readonly string[]): string[] {
  const granted = new Set(grantedManifest.map(p => p.toUpperCase()))
  return required.filter(permission => {
    const manifest = CONTRACT_PERMISSION_TO_MANIFEST[permission]
    if (manifest === null) return false
    if (manifest === undefined) return true
    return !granted.has(manifest.toUpperCase())
  })
}
