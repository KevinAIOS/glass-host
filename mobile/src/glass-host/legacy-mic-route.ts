import type {DeviceRoute} from "../../../aios/platform/device-routing-port"

/** Evaluate at the actual SDK write, after debounce. X3 PCM has its own future input adapter. */
export function legacyMicSettings(route: DeviceRoute, settings: Record<string, unknown>, x3AudioConfigured = false): Record<string, unknown> {
  return route === "x3" && !x3AudioConfigured
    ? {should_send_pcm: false, should_send_lc3: false, should_send_transcript: false}
    : route === "x3" ? {...settings, should_send_lc3: false, should_send_transcript: false} : settings
}
