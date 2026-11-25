import {beforeEach, expect, mock, test} from "bun:test"
import {updateBluetoothSettings} from "./audioTestMocks"

const disk: Record<string, unknown> = {}
let values: Record<string, unknown> = {}
let connection = {state: "disconnected"}
const settingsListeners = new Set<(next: Record<string, unknown>, previous: Record<string, unknown>) => void>()
const connectionListeners = new Set<() => void>()
const jobs = new Map<number, () => void>()
let id = 0
let hostPcmActive = false
const timers = {
  setTimeout: (fn: () => void) => {
    jobs.set(++id, fn)
    return id
  },
  clearTimeout: (key: number) => {
    jobs.delete(key)
  },
}
const ok = {is_error: () => false}
mock.module("../../utils/timers", () => ({BgTimer: timers}))
mock.module("../../../../../src/glass-host/device-resources", () => ({
  micStateCoordinator: {
    applyRuntimeOverrides: (settings: Record<string, unknown>) =>
      hostPcmActive ? {...settings, voice_activity_detection_enabled: false, loudness_gate_enabled: false} : settings,
  },
}))
mock.module("../GlassesReadiness", () => ({isGlassesConnected: (c: {state: string}) => c.state === "connected"}))
mock.module("../../facades/glassesSettings", () => ({
  glassesSettings: {available: () => ["preferred_mic", "camera_fov", "menu_apps"]},
}))
mock.module("../../stores/settings", () => ({
  SETTINGS: {preferred_mic: {persist: true}, camera_fov: {persist: true}, menu_apps: {persist: false}},
  PAIRING_IDENTITY_KEYS: ["default_wearable"],
  useSettingsStore: {
    subscribe: (_selector: unknown, fn: (next: Record<string, unknown>, previous: Record<string, unknown>) => void) => {
      settingsListeners.add(fn)
      return () => settingsListeners.delete(fn)
    },
    getState: () => ({
      getSetting: (key: string) => values[key],
      getBluetoothSettings: () => values,
      loadAllSettings: async () => {
        values = {...disk}
        return ok
      },
      setSetting: async (key: string, value: unknown) => {
        const previous = values
        disk[key] = value
        values = {...values, [key]: value}
        for (const fn of settingsListeners) fn(values, previous)
        return ok
      },
    }),
  },
}))
mock.module("../../stores/glasses", () => ({
  useGlassesStore: {
    subscribe: (fn: () => void) => {
      connectionListeners.add(fn)
      return () => connectionListeners.delete(fn)
    },
    getState: () => ({connection}),
  },
}))
const {deviceSettings} = await import("../../../../../src/glass-host/device-settings")
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
beforeEach(async () => {
  await deviceSettings.stop()
  for (const key of Object.keys(disk)) delete disk[key]
  values = {}
  connection = {state: "disconnected"}
  hostPcmActive = false
  updateBluetoothSettings.mockReset()
  updateBluetoothSettings.mockImplementation(async () => {})
})

test("cold start, changed preference and reconnect replay use persisted values without identity or credentials", async () => {
  Object.assign(disk, {
    preferred_mic: "glasses",
    core_token: "not-a-real-token",
    default_wearable: "other",
    menu_apps: ["old-app"],
  })
  await deviceSettings.start()
  expect(updateBluetoothSettings.mock.calls[0]![0]).toEqual({preferred_mic: "glasses"})
  await deviceSettings.save("setPreferredMic", ["phone"], undefined)
  const batch = [...jobs.values()]
  jobs.clear()
  batch.forEach((fn) => fn())
  await settle()
  expect(updateBluetoothSettings.mock.calls.at(-1)![0]).toEqual({preferred_mic: "phone"})
  await deviceSettings.stop()
  values = {}
  await deviceSettings.start()
  expect(updateBluetoothSettings.mock.calls.at(-1)![0]).toEqual({preferred_mic: "phone"})
  connection = {state: "connected"}
  hostPcmActive = true
  connectionListeners.forEach((fn) => fn())
  await settle()
  expect(updateBluetoothSettings.mock.calls.at(-1)![0]).toEqual({
    preferred_mic: "phone",
    voice_activity_detection_enabled: false,
    loudness_gate_enabled: false,
  })
  await deviceSettings.stop()
  expect(settingsListeners.size).toBe(0)
  expect(connectionListeners.size).toBe(0)
})

test("failed cold seed detaches subscriptions and a later start can recover", async () => {
  updateBluetoothSettings.mockRejectedValueOnce(new Error("native unavailable"))
  await expect(deviceSettings.start()).rejects.toThrow("native unavailable")
  expect(settingsListeners.size).toBe(0)
  await deviceSettings.start()
  await deviceSettings.stop()
})
