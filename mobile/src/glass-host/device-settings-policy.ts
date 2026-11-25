import type {DeviceMethod} from "../../modules/engine/src/device"

/** Persist preferences only; sensor capture, app leases and pairing are never restored as preferences. */
export function deviceSettingPatch(
  method: DeviceMethod,
  args: readonly unknown[],
  result: unknown,
): Record<string, unknown> {
  const keys: Partial<Record<DeviceMethod, string>> = {
    setPreferredMic: "preferred_mic",
    setScreenDisabled: "screen_disabled",
    setGalleryModeEnabled: "gallery_mode",
    setVoiceActivityDetectionEnabled: "voice_activity_detection_enabled",
    setLoudnessGateEnabled: "loudness_gate_enabled",
    setMaxVideoRecordingDuration: "button_max_recording_time",
  }
  const key = keys[method]
  if (key) return {[key]: args[0]}
  if (method === "setVideoRecordingDefaults")
    return {button_video_settings: {width: args[0], height: args[1], fps: args[2]}}
  if (method === "setCameraFov") {
    const ack = result as {fov: number; roiPosition: "center" | "bottom" | "top"}
    return {camera_fov: {fov: ack.fov, roi_position: {center: 0, bottom: 1, top: 2}[ack.roiPosition]}}
  }
  return {}
}

export function filterDeviceSettings(settings: Record<string, unknown>, allowed: readonly string[]) {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => allowed.includes(key)))
}
