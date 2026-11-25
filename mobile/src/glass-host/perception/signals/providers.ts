/**
 * Phone- and glasses-sourced signal providers.
 *
 * Everything the phone can measure itself lands in the SignalHub through
 * these providers. The device surface is an interface (`SignalDeviceDeps`) so
 * the behaviour is testable without React Native; `glass-signal-deps.ts` wires
 * the real event sources.
 *
 * An optional native phone observer supplies screen, unlock, call and headphones.
 * Missing bridges and motion classification are marked `not_supported` so a
 * reader gets an honest answer. Backend-computed signals (place, weather,
 * keyword) stay `no_data_yet` until lane B fills them in.
 */
import type {SignalHub} from "./hub"
import type {PhoneState} from "./phone-state"

export type LocationFix = {lat: number; lng: number; accuracy?: number; timestamp: number}

export interface SignalDeviceDeps {
  now(): number
  onHeadUp(fn: (up: boolean) => void): () => void
  onSpeaking(fn: (speaking: boolean) => void): () => void
  onGlassesBattery(fn: (level: number | null, charging: boolean) => void): () => void
  onGlassesConnection(fn: (connected: boolean) => void): () => void
  onCameraAvailable(fn: (available: boolean) => void): () => void
  /** Whether the connected glasses can show text: undefined while unknown. */
  onDisplayAvailable?(fn: (available: boolean | undefined) => void): () => void
  onPcm(fn: (bytes: Uint8Array) => void): () => void
  onLocation(fn: (fix: LocationFix) => void): () => void
  onPhoneState?(fn: (state: PhoneState) => void): () => void
  phoneBattery(): Promise<{level: number; charging: boolean} | null>
  /** True while a calendar event marked busy is in progress; a string says why it cannot be known. */
  calendarBusy(nowMs: number): Promise<boolean | "permission_denied" | "not_supported">
  /** Local wall-clock pieces for the time signals. */
  localTime(nowMs: number): {hhmm: string; weekday: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"; hour: number}
  interval(fn: () => void, ms: number): () => void
}

export const UNSUPPORTED_ON_PHONE = ["phone.screen", "phone.unlocked", "phone.in_call", "phone.headphones", "motion.activity"] as const

/** Approximate loudness in dB from 16-bit PCM: 0 dB is digital silence, ~96 dB is full scale. Not a calibrated meter. */
export function noiseLevelDb(bytes: Uint8Array): number | null {
  const samples = bytes.length >> 1
  if (!samples) return null
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const sample = (bytes[2 * i] | (bytes[2 * i + 1] << 8)) << 16 >> 16
    sum += sample * sample
  }
  const rms = Math.sqrt(sum / samples)
  if (rms < 1) return 0
  return Math.max(0, Math.min(120, Math.round(20 * Math.log10(rms / 32768) + 96)))
}

/** Sunrise/sunset are backend work; without them the contract's 06:00–18:00 fallback applies. */
export const daylight = (hour: number): "day" | "night" => (hour >= 6 && hour < 18 ? "day" : "night")

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const
export function localTimeOf(date: Date): {hhmm: string; weekday: (typeof WEEKDAYS)[number]; hour: number} {
  const pad = (n: number) => String(n).padStart(2, "0")
  return {hhmm: `${pad(date.getHours())}:${pad(date.getMinutes())}`, weekday: WEEKDAYS[date.getDay()], hour: date.getHours()}
}

export type ProviderOptions = {pollMs?: number; noiseWindowMs?: number}

/** Starts every provider; returns a function that stops them all. */
export function startSignalProviders(hub: SignalHub, deps: SignalDeviceDeps, options: ProviderOptions = {}): () => void {
  const pollMs = options.pollMs ?? 60_000
  const stops: Array<() => void> = []
  let active = true
  for (const signal of UNSUPPORTED_ON_PHONE) hub.unavailable(signal, "not_supported")
  if (deps.onPhoneState) stops.push(deps.onPhoneState(state => {
    if (!active) return
    const readings = [["phone.screen", state.screen], ["phone.unlocked", state.unlocked],
      ["phone.in_call", state.inCall], ["phone.headphones", state.headphones]] as const
    for (const [signal, value] of readings) {
      if (value === "permission_denied" || value === "not_supported" || value === "no_data_yet") hub.unavailable(signal, value)
      else hub.set(signal, value)
    }
  }))

  stops.push(deps.onHeadUp(up => hub.set("head.position", up ? "up" : "down")))
  stops.push(deps.onSpeaking(speaking => hub.set("audio.user_speaking", speaking)))
  stops.push(deps.onGlassesBattery(level => {
    if (typeof level === "number" && Number.isFinite(level) && level >= 0 && level <= 100) hub.set("glasses.battery", Math.round(level))
    else hub.unavailable("glasses.battery", "no_data_yet")
  }))
  stops.push(deps.onGlassesConnection(connected => {
    hub.set("glasses.connected", connected)
    if (!connected) for (const signal of ["glasses.battery", "head.position", "audio.user_speaking", "audio.noise_level", "glasses.camera_available"]) hub.unavailable(signal, "device_disconnected")
  }))
  stops.push(deps.onCameraAvailable(available => hub.set("glasses.camera_available", available)))
  if (deps.onDisplayAvailable) stops.push(deps.onDisplayAvailable(available => {
    if (available === undefined) hub.unavailable("glasses.display_available", "no_data_yet")
    else hub.set("glasses.display_available", available)
  }))
  stops.push(deps.onLocation(fix => hub.setLocation(fix)))

  // Noise: aggregate PCM energy over a window so the level does not flicker per packet.
  let noiseSum = 0, noiseCount = 0
  stops.push(deps.onPcm(bytes => {const db = noiseLevelDb(bytes); if (db !== null) {noiseSum += db; noiseCount++}}))
  stops.push(deps.interval(() => {
    if (!noiseCount) return
    hub.set("audio.noise_level", Math.round(noiseSum / noiseCount))
    noiseSum = 0; noiseCount = 0
  }, options.noiseWindowMs ?? 1000))

  const poll = () => {
    const now = deps.now()
    const time = deps.localTime(now)
    hub.set("time.local", time.hhmm, now)
    hub.set("time.weekday", time.weekday, now)
    hub.set("time.daylight", daylight(time.hour), now)
    void deps.phoneBattery().then(battery => {if (battery) hub.set("phone.battery", Math.round(battery.level))}).catch(() => {})
    void deps.calendarBusy(now).then(busy => {
      if (typeof busy === "boolean") hub.set("calendar.in_meeting", busy)
      else hub.unavailable("calendar.in_meeting", busy)
    }).catch(() => hub.unavailable("calendar.in_meeting", "not_supported"))
  }
  poll()
  stops.push(deps.interval(poll, pollMs))
  return () => {active = false; for (const stop of stops.splice(0)) stop()}
}
