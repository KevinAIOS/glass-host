import {requireOptionalNativeModule} from "expo-modules-core"
import type {MediaNativePort as importMediaNativePort} from "../../../aios/adapters/meta/media-controller"
import type {CapturedMedia} from "../../../aios/platform/media-store"

export type MetaSnapshot = {
  registered: boolean
  sdkVersion: string
  selected: string | null
  cameraPermission: boolean
  devices: {id: string; name: string; available: boolean; firmware: string; compatibility: string; battery?: number | null; charging?: boolean | null
    /** DAT wear signal: donned/doffed/unknown, open/closed/unknown. */
    donState?: string; hingeState?: string}[]
}
export interface MetaNative extends importMediaNativePort {
  start(): Promise<void>
  /** Local native stop; rejects unless DAT confirms the device session has stopped. */
  suspendForAiosPause(): Promise<void>
  restartHost(): Promise<void>
  register(): Promise<void>
  snapshot(): Promise<MetaSnapshot>
  checkCameraPermission(): Promise<boolean>
  requestCameraPermission(): Promise<boolean>
  select(id: string | null): Promise<void>
  /** Re-subscribe DAT's flows and lease the selected link again; true once it is connected. */
  reattach?(): Promise<boolean>
  capture(owner: string, id: string, mode: "snapshot" | "photo"): Promise<CapturedMedia & {frame_capture_elapsed_ms?: number}>
  warmup(owner: string, durationMs: number): Promise<void>
  warmupWithFps?(owner: string, durationMs: number, requestedFps: number): Promise<{requested_fps: number; actual_fps: number; reused: boolean}>
  /** Prepare the DAT device session only; never attach or start a camera. */
  prepareDeviceSession?(owner: string): Promise<boolean>
  /** Release only this owner's unused preparation; an adopted camera session survives. */
  releaseDeviceSession?(owner: string): Promise<void>
  cancel(owner: string | null): Promise<void>
  mediaReadIndex(): Promise<string | null>
  mediaWriteIndex(json: string): Promise<void>
  addListener(name: "frameAvailable", fn: (event: {deviceId: string; generation: number; sequence: number; emittedAtMs: number}) => void): {remove(): void}
  addListener(name: "change", fn: () => void): {remove(): void}
}
export const metaNative = requireOptionalNativeModule<MetaNative>("AIOSMetaGlasses")
export function requireMetaNative(): MetaNative {
  if (!metaNative) throw Object.assign(new Error("This Host build has no Meta adapter"), {code: "UNSUPPORTED_DEVICE"})
  return metaNative
}
