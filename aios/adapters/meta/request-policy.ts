/** These commands address Mentra firmware. They must not reach another paired SKU while Meta is selected. */
const unavailable = new Set([
  "miniapp_mic_set_vad_enabled",
  "miniapp_mic_set_loudness_gate_enabled",
  "miniapp_camera_fov",
  "miniapp_set_wifi_adb_state",
  "miniapp_imu_set_enabled",
  "miniapp_rgb_led",
  "miniapp_managed_stream_start",
  "miniapp_managed_stream_stop",
  "miniapp_meeting_join",
  "miniapp_meeting_leave",
  "miniapp_meeting_set_muted",
  "miniapp_meeting_update_video_source",
])
export const metaSupportsRequest = (type: string) => !unavailable.has(type)
