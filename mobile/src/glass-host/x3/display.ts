import {x3MiniappCameraAvailable} from "./miniapp-photo"
import {X3Error} from "../../../../aios/adapters/x3/wire"
import {X3Display} from "../../../../aios/adapters/x3/display"
import type {X3DeviceController} from "../../../../aios/adapters/x3/device-controller"
import type {PlatformSnapshot} from "../../../../aios/platform/facade"
import type {Capabilities} from "../../../modules/engine/src/types/hardware"
import type {DisplayProfile} from "../../../modules/engine/src/utils/display"

const localRequests = new Set([
  "miniapp_connect", "miniapp_auth_refresh", "miniapp_ping", "miniapp_pong", "miniapp_action_result",
  "aios_settings_get", "aios_settings_set", "aios_settings_delete", "aios_settings_list",
  ...["get", "set", "delete", "list", "clear", "has", "get_all", "set_multiple", "flush"].map(op => `miniapp_storage_${op}`),
  ...["create", "write", "commit", "abort", "get", "list", "delete", "clear", "usage", "open_read", "read", "close_read"].map(op => `miniapp_blob_${op}`),
  "miniapp_stop_audio", "miniapp_speaker_stream_abort", "miniapp_video_recording_stop",
  "miniapp_stream_stop", "miniapp_managed_stream_stop", "miniapp_navigation_stop",
  "miniapp_apps_stop", "miniapp_meeting_leave", "aios_perception_stream_stop", "aios_perception_unsubscribe",
  // Host-owned shared input retains schema, permission and device capability checks.
  // This does not enable inherited Mentra audio_chunk subscriptions.
  "aios_perception_stream_start",
  // These enter the existing owner-scoped Host adapters, not device SDK calls.
  // The gate is synchronous; permissions, leases and any backend waits remain
  // owned by those adapters. No additional queue or controller is introduced.
  "aios_perception_subscribe", "aios_perception_pause", "aios_perception_resume",
  "aios_perception_list", "aios_perception_read_signal", "aios_perception_program_report",
  "aios_code_ready", "aios_code_call", "aios_code_done", "aios_code_local_event",
])
const inputStreams = new Set(["aios_semantic_action", "aios_input_focus", "touch_event",
  "touch_event:single_tap", "touch_event:swipe_forward", "touch_event:swipe_backward",
  "aios_perception_event", "aios_perception_state", "aios_code_event"])

const sharedInputStream = /^aios_perception_chunk:str_(audio|video)_[A-Za-z0-9_-]+$/

/** Subscription batches replace the entire set. Reject mixed/unknown streams before
 * engine fanout can enable a legacy microphone, IMU or location subscription. */
export function x3SupportsRequest(type: string, payload?: Record<string, unknown>): boolean {
  if (type === "miniapp_subscribe") {
    const streams = payload?.subscriptions ?? payload?.streams
    return Array.isArray(streams) && streams.length <= 32 && streams.every(stream =>
      typeof stream === "string" && (inputStreams.has(stream) || sharedInputStream.test(stream)))
  }
  return localRequests.has(type) || ["miniapp_render", "miniapp_display", "aios_presentation", "miniapp_photo", "miniapp_photo_read"].includes(type)
}

export interface PhoneX3DisplayPorts {
  selected(): boolean
  platform(): PlatformSnapshot
  permissions(): PlatformSnapshot["permissions"]
  subscribePermissions(listener: () => void): () => void
  report(error: unknown): void
  controller: Pick<X3DeviceController, "identity" | "snapshot" | "request" | "onEvent">
  focus(): string | null
  forward(stream: string, value: Record<string, unknown>): void
  now(): number
}

/** No polling or new output queue. Engine flush waits for the existing bounded X3
 * request. Input is synchronous, focus checked, and subscribed only during runtime life. */
export function createPhoneX3Display(ports: PhoneX3DisplayPorts) {
  let active = false, generation = 0
  let removeInput: (() => void) | undefined
  let removePermissions: (() => void) | undefined
  let submittedSession: unknown
  const invalidate = () => {
    active = false; ++generation; token = undefined; submittedSession = undefined
    removeInput?.(); removeInput = undefined
    removePermissions?.(); removePermissions = undefined
  }
  let token: {session: unknown; generation: number} | undefined
  const identity = () => {
    const session = active ? ports.controller.identity() : null
    if (!session) return null
    if (!token || token.session !== session || token.generation !== generation) token = {session, generation}
    return token
  }
  const permitted = (id: string) => ports.permissions().some(p => p.id === id && p.scope === "host" && p.state === "granted")
  const available = () => {
    const platform = ports.platform(), state = ports.controller.snapshot()
    return active && ports.selected() && platform.device?.profile === "aios.device.rayneo-x3-pro" &&
      platform.connection.state === "connected" && platform.connection.ready &&
      permitted("aios.permission.device") && permitted("aios.permission.display") &&
      state?.capabilities.displayScene === true && !!state.display
  }
  const output = new X3Display({identity, available, request: (...args) => {
    submittedSession = args[0] === "display.scene" ? ports.controller.identity() : undefined
    return ports.controller.request(...args)
  }})
  const reconcilePermissions = () => {
    if (!active || (permitted("aios.permission.device") && permitted("aios.permission.display"))) return
    const session = submittedSession
    submittedSession = undefined
    // Invalidate in-flight receipts and old touch even if consent is immediately restored.
    token = undefined
    if (!session || !ports.selected() || ports.controller.identity() !== session) return
    // Revocation removes already submitted content, not a new display grant. Capture
    // the old connection synchronously; its bounded queue orders clear after scene.
    // The permission commit does not await BLE and repeated notifications add no work.
    void ports.controller.request("display.clear", {}, new AbortController().signal).catch(ports.report)
  }
  let profileKey = "", profile: DisplayProfile | undefined
  const displayProfile = (): DisplayProfile | undefined => {
    if (!available()) return undefined
    const metrics = ports.controller.snapshot()?.display
    if (!metrics) return undefined
    const key = JSON.stringify(metrics)
    if (key !== profileKey) {
      const m = metrics.fontMetrics
      profile = {
        id: metrics.profileId, name: "RayNeo X3 Pro", displayWidthPx: metrics.width, displayHeightPx: metrics.height,
        maxLines: Math.floor(metrics.height / metrics.lineHeightPx), lineHeightPx: metrics.lineHeightPx,
        maxPayloadBytes: 8192, bleChunkSize: 180,
        fontMetrics: {glyphWidths: new Map(Object.entries(m.glyphWidths)), defaultGlyphWidth: m.latinAdvancePx,
          renderFormula: width => width,
          uniformScripts: {cjk: m.cjkAdvancePx, hiragana: m.hiraganaAdvancePx, katakana: m.katakanaAdvancePx,
            korean: m.koreanAdvancePx, cyrillic: m.cyrillicAdvancePx},
          fallback: {latinMaxWidth: m.latinAdvancePx, unknownBehavior: "useLatinMax"}},
      }
      profileKey = key
    }
    return profile
  }
  const capabilities = (): Capabilities => {
    const metrics = available() ? ports.controller.snapshot()?.display : undefined
    const camera = x3MiniappCameraAvailable({active, selected: ports.selected(), platform: ports.platform(),
      permissions: ports.permissions(), session: ports.controller.identity(), snapshot: ports.controller.snapshot()})
    return {modelName: "RayNeo X3 Pro", hasDisplay: !!metrics,
      display: metrics ? {width: metrics.width, height: metrics.height, canPosition: true,
        maxTextElements: metrics.maxTextElements, maxImageElements: 0, shapes: [], partialUpdate: false} : null,
      hasCamera: camera, camera: camera ? {resolution: {width: 640, height: 480},
        video: {canRecord: false, canStream: false}} : null, hasMicrophone: false, microphone: null, hasSpeaker: false, speaker: null,
      hasIMU: false, imu: null, hasButton: false, button: null, hasLight: false, light: null,
      power: {hasExternalBattery: false}, hasWifi: false, hasOta: false}
  }
  return {output, displayProfile, capabilities,
    async stop(): Promise<void> {
      // Capture permission/session before synchronously closing input and invalidating
      // every in-flight output identity. No await can admit a new input in between.
      const canClear = available(), session = ports.controller.identity()
      invalidate()
      const epoch = generation
      if (!canClear || !session) return
      // Controller captures this exact connection synchronously, then its existing
      // bounded session queue orders clear after any earlier submitted scene.
      await ports.controller.request("display.clear", {}, new AbortController().signal)
      if (ports.controller.identity() !== session || generation !== epoch || !ports.selected())
        throw new X3Error("device_changed")
    },
    start(): () => void {
      removeInput?.()
      removePermissions?.()
      active = true; const epoch = ++generation
      removePermissions = ports.subscribePermissions(reconcilePermissions)
      const remove = ports.controller.onEvent(event => {
        if (!active || generation !== epoch || !permitted("aios.permission.input") || !ports.controller.snapshot()?.capabilities.input) return
        const input = output.input(event, ports.focus())
        if (input) ports.forward("touch_event", {...input, gestureName: input.kind, receivedAt: ports.now()})
      })
      removeInput = remove
      return () => {remove(); if (generation === epoch) invalidate()}
    },
  }
}
