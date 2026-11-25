import {beforeEach, expect, mock, test} from "bun:test"

let running = false
let paused = false
let pauseEpoch = 1
let generation = 1
const saved = new Map<string, unknown>()
let backendDeps: any, codeDeps: any, outboxDeps: any
let session: {token: string; userId?: string} | null = null
let hubNow = "1000"
const events: string[] = []
mock.module("../aios-run-state", () => ({isAiosPaused: () => paused, getAiosRunState: () => ({paused, generation, pauseEpoch})}))
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {}}))
mock.module("react-native", () => ({Platform: {OS: "android"}}))
mock.module("expo-file-system", () => ({File: class {}}))
mock.module("../../../modules/engine/src/services/AppRegistry", () => ({default: {subscribe: () => () => {}}}))
mock.module("../../../modules/engine/src/services/MiniappLauncher", () => ({miniappLauncher: {ensureRunning: async () => {events.push("launch")}, stop: async () => {events.push("stop-app")}}}))
mock.module("../../../modules/engine/src/services/MiniappRunningRegistry", () => ({miniappRunningRegistry: {has: () => running}}))
mock.module("../../../modules/engine/src/services/LocalMiniappRuntime", () => ({default: {waitForConnect: async () => {}, deliverEvent: () => events.push("deliver"), hostSpeak: async () => {events.push("speak"); return {ok: true, completed: true}}, hostPrepareSpeech: async () => {events.push("prepare"); return {play: async () => {events.push("audio-play"); return "played"}, cleanup: async () => {events.push("audio-cleanup")}}}}}))
mock.module("../../../modules/engine/src/utils/timers", () => ({BgTimer: {setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {}}}))
mock.module("../../../modules/engine/src/utils/storage/storage", () => ({storage: {load: (key: string) => ({is_ok: () => saved.has(key), value: saved.get(key)}), save: (key: string, value: unknown) => saved.set(key, value), remove: (key: string) => saved.delete(key)}}))
mock.module("../data/account", () => ({currentSession: () => session, onSessionChange: () => () => {}}))
mock.module("../data/source", () => ({hubSource: () => ({config: {kind: "http", baseUrl: "https://example.com"}}), subscribeHubSource: () => () => {}}))
mock.module("./experience-json-fetch", () => ({isPrivateExperienceUrl: () => false, experienceJsonFetch: async () => ({ok: true, headers: {get: () => hubNow}, json: async () => ({products: []})})}))
mock.module("../package-native", () => ({packageManager: {list: () => [], subscribe: () => () => {}}, verifyManagedLaunch: async () => {}}))
mock.module("../media-native", () => ({mediaId: () => "id"}))
mock.module("../code/code-host", () => ({CodeRuntimeHost: class {
  constructor(deps: any) {codeDeps = deps}
  hubNow() {}
  slotBySlug() {return null}
  hubCodeEvent() {events.push("code-event")}
  reconcileServerOutputs() {events.push("clear-output")}
  forget() {}
  async unmounted() {}
  stopping() {}
}}))
mock.module("../code/code-outbox", () => ({CodeOutbox: class {constructor(deps: any) {outboxDeps = deps} start() {events.push("outbox-start")} stop() {events.push("outbox-stop")} reset() {}}}))

// Dedicated process: platform ports are mocked; the production backend, cache,
// mount/run authority and PhoneExperienceHost.sensorUse are all real imports.
const {PhoneExperienceHost} = await import("./native-experiences")
const {RemoteSubscriptionBackend} = await import("./signals/remote-backend")

for (const scenario of ["same", "replaced", "disconnected"] as const) test(`real lease cache expiry in sensor-use: ${scenario}`, async () => {
  const host = new PhoneExperienceHost(() => {}, () => {}) as any
  expect(host.backend).toBeInstanceOf(RemoteSubscriptionBackend)
  let clock = 1000, sourceGets = 0, uses = 0
  const binding = {slug: "test", digest: "release", packageName: "test.package", packageDigest: "package"}
  host.backend.now = () => clock
  host.resolve = async () => binding
  host.active = () => true
  running = true
  host.request = async (path: string) => {
    if (path.endsWith("/source")) {
      sourceGets++
      return {source: sourceGets > 1 && scenario === "disconnected" ? null : {lease_id: sourceGets > 1 && scenario === "replaced" ? "other" : "same", expires_in_ms: 1000}}
    }
    if (path.endsWith("/mount")) return {ok: true, subscriptions: [], mount_id: "mount"}
    if (path.endsWith("/runs")) return {ok: true, run_id: "run"}
    if (path.endsWith("/sensor-use")) {
      uses++; clock = 2001
      expect(host.backend.currentSource()).toBeNull()
      expect(host.backend.runId(binding.packageName)).toBeNull()
      return {ok: true, allowed: true}
    }
    throw Error("unexpected request")
  }
  expect((await host.backend.mount(binding.packageName)).ok).toBe(true)
  expect((await host.backend.beginRun(binding.packageName, "launch")).ok).toBe(true)
  const epoch = host.epoch
  expect(await host.sensorUse(binding.packageName, "aios.permission.camera", "use")).toBe(scenario === "same")
  expect(sourceGets).toBe(2)
  expect(uses).toBe(1)
  expect(host.backend.runId(binding.packageName)).toBe(scenario === "same" ? "run" : null)
  expect(host.epoch).toBe(scenario === "same" ? epoch : epoch + 1)
})
