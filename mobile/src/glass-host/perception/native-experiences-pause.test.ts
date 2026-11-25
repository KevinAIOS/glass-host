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
}}))
mock.module("../code/code-outbox", () => ({CodeOutbox: class {constructor(deps: any) {outboxDeps = deps} start() {events.push("outbox-start")} stop() {events.push("outbox-stop")} reset() {}}}))
mock.module("./signals/remote-backend", () => ({RemoteSubscriptionBackend: class {
  constructor(deps: any) {backendDeps = deps}
  start() {events.push("backend-start")}
  reset() {events.push("backend-reset")}
  close() {events.push("backend-close")}
  async mount() {return {ok: true}}
}}))
const {PhoneExperienceHost} = await import("./native-experiences")
beforeEach(() => {running = false; paused = false; pauseEpoch = 1; generation = 1; saved.clear(); session = null; hubNow = "1000"; events.length = 0})

test("paused or stopped host cannot launch local code or produce speech", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  paused = true
  host.start()
  expect(events).toEqual([])
  await expect(codeDeps.app.ensure("app")).rejects.toThrow("AIOS_PAUSED")
  await expect(codeDeps.local.speak("app", "old")).rejects.toThrow("AIOS_PAUSED")
  expect(() => codeDeps.app.deliver("app", {})).toThrow("AIOS_PAUSED")
  expect(events).toEqual([])
})

test("stop invalidates already accepted code event while refresh is pending, even after resume", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.start()
  let finish!: () => void
  host.refresh = () => new Promise<void>(resolve => {finish = resolve})
  backendDeps.onCode("pill", {data: {}})
  paused = true
  const stopped = host.stop()
  expect(events).toContain("backend-close")
  expect(events).toContain("outbox-stop")
  paused = false
  host.start()
  finish()
  await stopped
  await Promise.resolve()
  expect(events).not.toContain("code-event")
  host.stop()
})

test("pause during app startup prevents connection result from dispatching code", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.start()
  const launching = codeDeps.app.ensure("app")
  paused = true
  await expect(launching).rejects.toThrow("AIOS_PAUSED")
  expect(events).toContain("launch")
  expect(events).not.toContain("deliver")
  host.stop()
})


test("prepared audio from an old generation cannot play after explicit resume", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.start()
  const prepared = await codeDeps.local.prepareSpeech("app", "old")
  paused = true
  await host.stop()
  paused = false
  host.start()
  expect(await prepared.play()).toBe("discarded")
  expect(events).not.toContain("audio-play")
  await prepared.cleanup()
  expect(events).toContain("audio-cleanup")
  host.stop()
})


test("service-only resume drops queued outputs using Hub clock and fails closed without its header", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.setTaskRestore(false)
  host.start()
  expect(await outboxDeps.notify({created_at_ms: 999999})).toBe("discarded")
  backendDeps.onCode("pill", {type: "output", at_ms: 999999, data: {}})
  expect(events).not.toContain("code-event")
  session = {token: "test"}
  hubNow = ""
  await host.request("/clock")
  expect(await outboxDeps.notify({created_at_ms: 999999})).toBe("discarded")
  hubNow = "1000"
  await host.request("/clock")
  expect(await outboxDeps.notify({created_at_ms: 1000})).toBe("discarded")
  backendDeps.onCode("pill", {type: "output", at_ms: 999, data: {}})
  expect(events).not.toContain("code-event")
  host.refresh = async () => {}
  backendDeps.onCode("pill", {type: "output", at_ms: 1001, data: {}})
  await Promise.resolve()
  expect(events).toContain("code-event")
  host.stop()
})

test("service-only resume requires explicit launch before a phone Experience can run", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.setTaskRestore(false)
  host.start()
  session = {token: "test", userId: "u"}
  ;(host as any).declared = () => ({})
  ;(host as any).identities.set("app", {digest: "d", packageDigest: "d"})
  host.resolve = async () => ({slug: "pill", digest: "d", packageName: "app", packageDigest: "d"})
  ;(host.backend as any).runId = () => "new-run"
  await expect(host.beforeLaunch("app")).rejects.toThrow("AIOS_TASK_REQUIRES_EXPLICIT_LAUNCH")
  let refreshed = 0
  host.refresh = async () => {refreshed++}
  await host.allowExplicitLaunch("app")
  await host.beforeLaunch("app")
  expect(refreshed).toBe(1)
  host.stop()
})

function authorizedHost() {
  const host = new PhoneExperienceHost(() => {}, () => {})
  host.setTaskRestore(false)
  host.refresh = async () => {}
  host.start()
  ;(host as any).declared = () => ({})
  ;(host as any).identities.set("app", {digest: "d", packageDigest: "d"})
  host.resolve = async () => ({slug: "pill", digest: "d", packageName: "app", packageDigest: "d"})
  ;(host.backend as any).runId = () => "run"
  return host
}

test("cold host restores explicit task but another pause revokes it", async () => {
  session = {token: "test", userId: "u"}
  await authorizedHost().allowExplicitLaunch("app")
  const cold = authorizedHost()
  await cold.beforeLaunch("app")
  pauseEpoch++
  await expect(cold.beforeLaunch("app")).rejects.toThrow("AIOS_TASK_REQUIRES_EXPLICIT_LAUNCH")
})

test("late explicit authorization cannot cross pause or explicit stop", async () => {
  session = {token: "test", userId: "u"}
  for (const interrupt of [() => {pauseEpoch++; generation++}, (host: PhoneExperienceHost) => host.revokeExplicitLaunch("app")]) {
    const host = authorizedHost()
    let finish!: () => void
    host.refresh = () => new Promise<void>(resolve => {finish = resolve})
    const pending = host.allowExplicitLaunch("app")
    interrupt(host)
    finish()
    await expect(pending).rejects.toThrow("EXPERIENCE_RUN_EXPIRED")
    expect(saved.size).toBe(0)
  }
})

test("missing native pause epoch preserves pre-pause launch but cannot grant recovery", async () => {
  session = {token: "test", userId: "u"}
  pauseEpoch = undefined as any
  const host = authorizedHost()
  await expect(host.allowExplicitLaunch("app")).rejects.toThrow("EXPERIENCE_INSTALLATION_NOT_APPROVED")
  host.setTaskRestore(true)
  await host.allowExplicitLaunch("app")
  expect(saved.size).toBe(0)
})


test("sensor-use false diagnostics distinguish each boundary and reset after success", async () => {
  const host = new PhoneExperienceHost(() => {}, () => {}) as any
  let active = true, lease: any = {lease_id: "private-lease"}, run: any = "private-run", current: any = lease
  let response: any = {ok: true, allowed: true}; let after = () => {}
  host.active = () => active
  host.resolve = async () => ({slug: "private-slug"})
  host.backend.source = async () => lease
  host.backend.currentSource = () => current
  host.backend.runId = () => run
  host.request = async () => {after(); return response}
  running = true
  const entries: string[] = []; const original = console.info
  console.info = (...args) => {entries.push(JSON.stringify(args))}
  const use = () => host.sensorUse("private-owner", "aios.permission.camera", "private-use")
  try {
    const check = async (reason: string) => {expect(await use()).toBe(false); expect(entries.at(-1)).toContain(reason)}
    active = false; await check("inactive"); const n = entries.length; await use(); expect(entries.length).toBe(n); active = true
    lease = null; await check("no_lease"); lease = current
    run = null; await check("no_run"); run = "private-run"
    running = false; await check("not_running"); running = true
    response = {ok: false, allowed: true}; await check("response_not_ok")
    response = {ok: true, allowed: false}; await check("response_not_allowed")
    response = {ok: true, allowed: true}; after = () => {current = null}; await check("post_lease_changed"); current = lease
    after = () => {run = "changed"}; await check("post_run_changed"); run = "private-run"
    after = () => {host.epoch++}; await check("epoch_changed")
    after = () => {}; expect(await use()).toBe(true)
    active = false; await check("inactive"); expect(entries.length).toBe(n + 9)
    expect(entries.join()).not.toContain("private-")
    host.reset(); expect(host.sensorDiagnostics.size).toBe(0)
  } finally {console.info = original}
})


test("sensor-use refreshes expired cache once only after permission success and keeps authority boundaries", async () => {
  const original = console.info; console.info = () => {}
  try {
    for (const mode of ["same", "different", "null", "epoch", "stop", "run", "denied", "not_ok", "error", "valid"] as const) {
      const host = new PhoneExperienceHost(() => {}, () => {}) as any
      const lease = {lease_id: "old"}; let current: any = lease, run = "run", active = true, calls = 0
      running = true
      host.active = () => active
      host.resolve = async () => ({slug: "test"})
      host.backend.currentSource = () => current
      host.backend.runId = () => run
      host.backend.source = async () => {
        if (++calls === 1) return lease
        if (mode === "error") throw Error("source unavailable")
        if (mode === "epoch") host.epoch++
        if (mode === "stop") active = false
        if (mode === "run") run = "replacement"
        current = mode === "null" ? null : mode === "different" ? {lease_id: "replacement"} : lease
        return current
      }
      host.request = async () => {if (mode !== "valid") current = null; return {ok: mode !== "not_ok", allowed: mode !== "denied"}}
      const result = host.sensorUse("owner", "aios.permission.camera", "use")
      if (mode === "error") await expect(result).rejects.toThrow("source unavailable")
      else expect(await result).toBe(mode === "same" || mode === "valid")
      expect(calls).toBe(["denied", "not_ok", "valid"].includes(mode) ? 1 : 2)
    }
  } finally {console.info = original}
})
