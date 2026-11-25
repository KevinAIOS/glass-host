// Isolated process: native modules are replaced, no camera/account/network access.
import {expect, mock, test} from "bun:test"
import {acceptAiosRunState} from "./aios-run-state"
const events: string[] = []
let lifecycle: {start(restore: boolean): Promise<void>; stop(): Promise<void>}
let releasePermission: (() => void) | undefined
mock.module("expo-localization", () => ({getLocales: () => [{languageCode: "zh"}]}))
mock.module("./copy", () => ({zh: {}, en: {}}))
mock.module("./aios-runtime-control", () => ({attachAiosRuntimeControl: (host: typeof lifecycle) => {
  events.push("attach"); lifecycle = host; return () => {events.push("detach")}
}}))
mock.module("./controller", () => ({GlassHostController: class {
  async start() {events.push("device")}
  stop() {events.push("device-stop")}
}}))
mock.module("./data/account", () => ({restoreSession: () => {events.push("account")}}))
mock.module("./platform", () => ({hostPlatform: {}, refreshDeviceAccess: () => {
  events.push("permissions"); return new Promise<void>(resolve => {releasePermission = resolve})
}}))
mock.module("./runtime-device-bridge", () => ({RuntimeDeviceBridge: class {
  setSuspended(value: boolean) {events.push(`bridge-suspend:${value}`)}
  start() {events.push("bridge"); return () => {events.push("bridge-stop")}}
}}))
mock.module("./runtime-host", () => ({runtimeWorkbench: {}, runtimeVoice: {}}))
mock.module("./media-native", () => ({startMediaDelivery: () => {events.push("media"); return () => {events.push("media-stop")}}}))
mock.module("./miniapps", () => ({startLocalMiniapps: async ({restoreTasks}: {restoreTasks: boolean}) => {events.push(`tasks:${restoreTasks}`)}, stopLocalMiniapps: async () => {events.push("tasks-stop")}}))
mock.module("./ota-host", () => ({hostOta: {shutdown: async () => {events.push("ota-stop")}}}))
const {ensureHostServices} = await import("./host-services")
test("service cold entry restores account and attaches once without mounting UI", () => {
  ensureHostServices(); ensureHostServices(); ensureHostServices()
  expect(events).toEqual(["account", "attach"])
})
test("pause during permission restoration invalidates startup before device/media/tasks", async () => {
  events.length = 0
  acceptAiosRunState({paused: false, generation: 1, phase: "running"})
  const starting = lifecycle.start(true)
  acceptAiosRunState({paused: true, generation: 2, phase: "pausing"})
  await lifecycle.stop()
  releasePermission!(); await starting
  expect(events).not.toContain("device")
  expect(events).not.toContain("bridge")
  expect(events).not.toContain("media")
  expect(events).not.toContain("tasks:true")
})
test("explicit resume reuses host with task policy and pause stops every active local resource", async () => {
  events.length = 0
  acceptAiosRunState({paused: false, generation: 3, phase: "running", hasPaused: true})
  const starting = lifecycle.start(false)
  releasePermission!(); await starting
  expect(events).toContain("tasks:false")
  await lifecycle.stop()
  for (const value of ["device-stop", "bridge-stop", "media-stop", "tasks-stop", "ota-stop"]) expect(events).toContain(value)
  ensureHostServices()
  expect(events).not.toContain("attach")
})
