import {expect, test} from "bun:test"
import {SignalHub} from "./hub"
import {daylight, localTimeOf, noiseLevelDb, startSignalProviders, type SignalDeviceDeps} from "./providers"
import type {PhoneState} from "./phone-state"

function fakeDevice() {
  let time = 1000
  type Handler = (...args: unknown[]) => void
  const handlers: Record<string, Handler[]> = {}
  const on = <T extends unknown[]>(name: string) => (fn: (...args: T) => void) => {
    const handler = fn as unknown as Handler
    ;(handlers[name] ??= []).push(handler)
    return () => {handlers[name] = handlers[name].filter(h => h !== handler)}
  }
  const fire = (name: string, ...args: unknown[]) => {for (const h of handlers[name] ?? []) h(...args)}
  const intervals: Array<{fn: () => void; ms: number}> = []
  let battery: {level: number; charging: boolean} | null = {level: 77, charging: false}
  let calendar: boolean | "permission_denied" | "not_supported" = "permission_denied"
  const deps: SignalDeviceDeps = {
    now: () => time,
    onHeadUp: on<[boolean]>("head"), onSpeaking: on<[boolean]>("speaking"), onGlassesBattery: on<[number | null, boolean]>("battery"),
    onGlassesConnection: on<[boolean]>("connection"), onCameraAvailable: on<[boolean]>("camera"), onPcm: on<[Uint8Array]>("pcm"), onLocation: on<[{lat: number; lng: number; timestamp: number}]>("location"),
    phoneBattery: async () => battery,
    calendarBusy: async () => calendar,
    localTime: () => ({hhmm: "09:30", weekday: "tue", hour: 9}),
    interval: (fn, ms) => {intervals.push({fn, ms}); return () => {const i = intervals.findIndex(x => x.fn === fn); if (i >= 0) intervals.splice(i, 1)}},
  }
  return {deps, fire, intervals, setBattery: (v: typeof battery) => {battery = v}, setCalendar: (v: typeof calendar) => {calendar = v}, tick: (ms: number) => {for (const i of intervals) if (i.ms === ms) i.fn()}, handlers}
}

const flush = async () => {for (let i = 0; i < 5; i++) await Promise.resolve()}

test("providers fill the hub from device events and mark what the phone cannot measure", async () => {
  const hub = new SignalHub(() => 1000)
  const device = fakeDevice()
  const stop = startSignalProviders(hub, device.deps)
  await flush()
  expect(hub.read("phone.screen")).toMatchObject({available: false, unavailable_reason: "not_supported"})
  expect(hub.value("time.local")).toBe("09:30"); expect(hub.value("time.weekday")).toBe("tue"); expect(hub.value("time.daylight")).toBe("day")
  expect(hub.value("phone.battery")).toBe(77)
  expect(hub.read("calendar.in_meeting")).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  device.fire("head", true); device.fire("speaking", true); device.fire("battery", 63.6, false); device.fire("camera", true); device.fire("connection", true)
  expect(hub.value("head.position")).toBe("up"); expect(hub.value("audio.user_speaking")).toBe(true); expect(hub.value("glasses.battery")).toBe(64)
  expect(hub.value("glasses.camera_available")).toBe(true); expect(hub.value("glasses.connected")).toBe(true)
  device.fire("location", {lat: 1, lng: 2, timestamp: 3})
  expect(hub.location()).toMatchObject({lat: 1, lng: 2})
  const loud = new Uint8Array(3200); for (let i = 0; i < loud.length; i += 2) {loud[i] = 0x00; loud[i + 1] = 0x40}
  device.fire("pcm", loud); device.tick(1000)
  expect(hub.value("audio.noise_level")).toBeGreaterThan(80)
  device.setCalendar(true); device.tick(60_000); await flush()
  expect(hub.value("calendar.in_meeting")).toBe(true)
  device.fire("connection", false)
  expect(hub.read("glasses.battery")).toMatchObject({available: false, unavailable_reason: "device_disconnected"})
  expect(hub.value("glasses.connected")).toBe(false)
  device.fire("connection", true)
  device.fire("battery", null, false)
  expect(hub.read("glasses.battery")).toMatchObject({available: false, unavailable_reason: "no_data_yet"})
  stop()
  expect(device.intervals).toHaveLength(0)
  expect(Object.values(device.handlers).flat()).toHaveLength(0)
})

test("noise level, daylight and local time helpers", () => {
  expect(noiseLevelDb(new Uint8Array(0))).toBeNull()
  expect(noiseLevelDb(new Uint8Array(64))).toBe(0)
  const full = new Uint8Array(64); for (let i = 0; i < full.length; i += 2) {full[i] = 0xff; full[i + 1] = 0x7f}
  expect(noiseLevelDb(full)).toBe(96)
  expect(daylight(5)).toBe("night"); expect(daylight(6)).toBe("day"); expect(daylight(17)).toBe("day"); expect(daylight(18)).toBe("night")
  expect(localTimeOf(new Date(2026, 8, 22, 7, 5))).toEqual({hhmm: "07:05", weekday: "tue", hour: 7})
})

test("native phone changes enter the hub while reader grants and unsupported motion remain enforced", () => {
  const hub = new SignalHub(() => 1000)
  const device = fakeDevice()
  let changed!: (state: PhoneState) => void
  let removed = false
  const stop = startSignalProviders(hub, {...device.deps, onPhoneState: listener => {
    changed = listener
    listener({screen: "on", unlocked: true, inCall: "permission_denied", headphones: false})
    return () => {removed = true}
  }})
  expect(hub.value("phone.screen")).toBe("on")
  expect(hub.value("phone.unlocked")).toBe(true)
  expect(hub.read("phone.in_call")).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  expect(hub.read("phone.unlocked", false)).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  expect(hub.read("motion.activity")).toMatchObject({available: false, unavailable_reason: "not_supported"})
  changed({screen: "off", unlocked: false, inCall: true, headphones: true})
  expect(hub.value("phone.in_call")).toBe(true)
  expect(hub.value("phone.headphones")).toBe(true)
  changed({screen: "off", unlocked: false, inCall: "permission_denied", headphones: false})
  expect(hub.read("phone.in_call")).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  stop()
  expect(removed).toBe(true)
  changed({screen: "on", unlocked: true, inCall: false, headphones: false})
  expect(hub.value("phone.screen")).toBe("off")
})
