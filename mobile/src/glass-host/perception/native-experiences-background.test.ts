import {afterEach, beforeEach, expect, mock, test} from "bun:test"
const {Response: RNResponse} = require("../../../node_modules/whatwg-fetch/dist/fetch.umd.js") as {Response: typeof Response}

let paused = false
let backendDeps: any, codeDeps: any, outboxDeps: any
let session: {token: string} | null = null
let baseUrl = "https://example.com"
const platform = {OS: "android"}
const nativeCalls: Array<{id: string; url: string; method: string; headers: Record<string, string>; body: string | null; resolve: (value: any) => void; reject: (reason: unknown) => void}> = []
const cancelled: string[] = [], clocks: number[] = [], lanCalls: string[] = []
const deadlines = new Map<number, {fn: () => void; ms: number}>()
let timerId = 0, ordinaryTimers = 0
const native = {
  requestRuntimeJson(id: string, url: string, method: string, headers: Record<string, string>, body: string | null) {
    return new Promise((resolve, reject) => nativeCalls.push({id, url, method, headers, body, resolve, reject}))
  },
  cancelRuntimeJson(id: string) {cancelled.push(id)},
}
const originalTimer = globalThis.setTimeout, originalResponse = globalThis.Response, originalFetch = globalThis.fetch
const reply = (overrides: Record<string, unknown> = {}) => ({status: 200, statusText: "OK", url: baseUrl, headers: {"X-AIOS-Now": "2000"}, body: '{"answer":"yes"}', ...overrides})
const flush = async () => {for (let i = 0; i < 30; i++) await Promise.resolve()}
const events: string[] = []
mock.module("../aios-run-state", () => ({isAiosPaused: () => paused, getAiosRunState: () => ({paused, generation: 1, pauseEpoch: 0})}))
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: native}))
mock.module("react-native", () => ({Platform: platform}))
mock.module("expo-file-system", () => ({File: class {}}))
mock.module("../../../modules/engine/src/services/AppRegistry", () => ({default: {subscribe: () => () => {}}}))
mock.module("../../../modules/engine/src/services/MiniappLauncher", () => ({miniappLauncher: {ensureRunning: async () => {events.push("launch")}, stop: async () => {events.push("stop-app")}}}))
mock.module("../../../modules/engine/src/services/MiniappRunningRegistry", () => ({miniappRunningRegistry: {has: () => false}}))
mock.module("../../../modules/engine/src/services/LocalMiniappRuntime", () => ({default: {waitForConnect: async () => {}, deliverEvent: () => events.push("deliver"), hostSpeak: async () => {events.push("speak"); return {ok: true, completed: true}}, hostPrepareSpeech: async () => {events.push("prepare"); return {play: async () => {events.push("audio-play"); return "played"}, cleanup: async () => {events.push("audio-cleanup")}}}}}))
mock.module("../../../modules/engine/src/utils/timers", () => ({BgTimer: {setTimeout: (fn: () => void, ms: number) => {const id = ++timerId; deadlines.set(id, {fn, ms}); return id}, clearTimeout: (id: number) => deadlines.delete(id), setInterval: () => 1, clearInterval: () => {}}}))
mock.module("../../../modules/engine/src/utils/storage/storage", () => ({storage: {load: () => ({is_ok: () => false}), save: () => {}, remove: () => {}}}))
mock.module("../data/account", () => ({currentSession: () => session, onSessionChange: () => () => {}}))
mock.module("../data/source", () => ({hubSource: () => ({config: {kind: "http", baseUrl}}), subscribeHubSource: () => () => {}}))
mock.module("../package-native", () => ({packageManager: {list: () => [], subscribe: () => () => {}}, verifyManagedLaunch: async () => {}}))
mock.module("../media-native", () => ({mediaId: () => "id"}))
mock.module("../code/code-host", () => ({CodeRuntimeHost: class {
  constructor(deps: any) {codeDeps = deps}
  hubNow(value: number) {clocks.push(value)}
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
}}))

mock.module("@mentra/crust", () => ({default: {nativeHttpRequest: async (_method: string, url: string) => {lanCalls.push(url); return reply()}}}))
const {PhoneExperienceHost} = await import("./native-experiences")
beforeEach(() => {
  paused = false; session = null; baseUrl = "https://example.com"; platform.OS = "android"
  nativeCalls.length = cancelled.length = clocks.length = lanCalls.length = events.length = 0
  deadlines.clear(); ordinaryTimers = 0
  globalThis.Response = RNResponse as typeof Response
  globalThis.setTimeout = (() => {ordinaryTimers++; return 1}) as unknown as typeof setTimeout
})
afterEach(() => {globalThis.setTimeout = originalTimer; globalThis.Response = originalResponse; globalThis.fetch = originalFetch})
function host() {
  const host = new PhoneExperienceHost(() => {}, error => {throw error})
  host.start() // no session yet: do not trigger unrelated library refresh
  session = {token: "test-token"}
  return host
}

test("production Experience JSON request settles native layer2 reply with RN timers frozen", async () => {
  const h = host()
  let value: unknown
  const pending = h.request("/api/v1/phone/perception/layer2/judge", "POST", {frame: "test"}).then(result => {value = result})
  expect(nativeCalls).toHaveLength(1)
  expect(nativeCalls[0]).toMatchObject({url: baseUrl + "/api/v1/phone/perception/layer2/judge", method: "POST", headers: {Authorization: "Bearer test-token", "Content-Type": "application/json"}, body: '{"frame":"test"}'})
  nativeCalls[0]!.resolve(reply())
  await flush()
  expect(value).toEqual({answer: "yes"})
  expect(clocks).toEqual([2000])
  expect(ordinaryTimers).toBe(0)
  expect(deadlines.size).toBe(0)
  await pending
  await h.stop()
})

for (const reason of ["signal", "12-second timeout", "stop"] as const) {
  test(`production Experience request ${reason} settles without native completion and ignores late reply`, async () => {
    const h = host(), abort = new AbortController()
    let error: any, succeeded = false
    const pending = h.request("/judge", "POST", {}, abort.signal).then(() => {succeeded = true}, e => {error = e})
    const timeout = [...deadlines.values()].find(value => value.ms === 12000)
    expect(timeout).toBeDefined()
    if (reason === "signal") abort.abort()
    else if (reason === "stop") await h.stop()
    else timeout!.fn()
    await flush()
    expect(error?.name).toBe("AbortError")
    expect(cancelled).toEqual([nativeCalls[0]!.id])
    nativeCalls[0]!.resolve(reply())
    await flush()
    expect(succeeded).toBe(false)
    expect(clocks).toEqual([])
    expect(ordinaryTimers).toBe(0)
    expect(deadlines.size).toBe(0)
    await pending
    await h.stop()
  })
}

test("production Experience request preserves HTTP failures and truncated-body rejection", async () => {
  const h = host()
  const failure = h.request("/judge").catch(error => error)
  nativeCalls[0]!.resolve(reply({status: 403, statusText: "Forbidden", body: '{"error":{"message":"denied","code":"NO_PERMISSION"}}'}))
  expect(await failure).toMatchObject({message: "denied", status: 403, code: "NO_PERMISSION"})
  const truncated = h.request("/judge").catch(error => error)
  nativeCalls[1]!.reject(new Error("Response body truncated"))
  expect(((await truncated) as Error).message).toBe("Response body truncated")
  expect(ordinaryTimers).toBe(0)
  await h.stop()
})

for (const change of ["identity", "backend"] as const) {
  test(`production Experience request rejects ${change} switch before updating Hub clock`, async () => {
    const h = host()
    const pending = h.request("/judge").catch(error => error)
    if (change === "identity") session = {token: "other-token"}
    else baseUrl = "https://other.example.com"
    nativeCalls[0]!.resolve(reply())
    expect(await pending).toMatchObject({message: "PHONE_AUTH_CHANGED", status: 401})
    expect(clocks).toEqual([])
    await h.stop()
  })
}

test("private IPv4 keeps native LAN selector and iOS keeps original fetch", async () => {
  const h = host()
  for (const address of ["10.0.0.2", "172.16.0.2", "172.31.1.2", "192.168.1.2"]) {
    baseUrl = `http://${address}:8080`
    expect(await h.request<{answer: string}>("/judge")).toEqual({answer: "yes"})
  }
  expect(lanCalls).toHaveLength(4)
  expect(nativeCalls).toHaveLength(0)
  platform.OS = "ios"
  let iosUrl = ""
  globalThis.fetch = (async input => {iosUrl = String(input); return new Response('{"ios":true}', {headers: {"X-AIOS-Now": "2000"}})}) as typeof fetch
  baseUrl = "https://example.com"
  expect(await h.request<{ios: boolean}>("/judge")).toEqual({ios: true})
  expect(iosUrl).toBe("https://example.com/judge")
  expect(nativeCalls).toHaveLength(0)
  await h.stop()
})

test("already aborted request never dispatches and malformed JSON never updates clock", async () => {
  const h = host(), abort = new AbortController()
  abort.abort()
  await expect(h.request("/judge", "POST", {}, abort.signal)).rejects.toThrow("aborted")
  expect(nativeCalls).toHaveLength(0)
  const malformed = h.request("/judge").catch(error => error)
  nativeCalls[0]!.resolve(reply({body: "{truncated"}))
  expect(await malformed).toBeInstanceOf(SyntaxError)
  expect(clocks).toEqual([])
  expect(deadlines.size).toBe(0)
  await h.stop()
})

test("public IPv4 adjacent to private ranges still uses background native HTTP", async () => {
  const h = host()
  for (const address of ["172.15.0.1", "172.32.0.1", "192.169.1.2", "203.0.113.69"]) {
    baseUrl = `http://${address}:8080`
    const pending = h.request("/judge")
    nativeCalls.at(-1)!.resolve(reply())
    expect(await pending).toEqual({answer: "yes"})
  }
  expect(nativeCalls).toHaveLength(4)
  expect(lanCalls).toHaveLength(0)
  await h.stop()
})
