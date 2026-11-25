import React from "react"
import {createMMKV} from "react-native-mmkv"

// Match native MMKV isolation: an account snapshot must not share storage with
// source/session preferences merely because the test runs without a device.
jest.mock("react-native-mmkv", () => {
  const stores = new Map<string, Map<string, string>>()
  return {createMMKV: ({id}: {id: string}) => {
    let values = stores.get(id)
    if (!values) stores.set(id, values = new Map())
    return {
      getString: (key: string) => values!.get(key),
      set: (key: string, value: string) => values!.set(key, value),
      remove: (key: string) => values!.delete(key),
      clearAll: () => values!.clear(),
      getAllKeys: () => [...values!.keys()],
    }
  }}
})
jest.mock("../local-service-bridge", () => ({
  localIdentity: {get: jest.fn(() => "test-device")},
  setLocalMiniappAccount: jest.fn(),
}))

type ReactTestRenderer = {unmount(): void}
const {act, create} = require("../../../node_modules/react-test-renderer") as {
  act(callback: () => void | Promise<void>): Promise<void>
  create(element: React.ReactElement): ReactTestRenderer
}

// The requests below use the real HTTP/account/source modules and a fake network.
// They do not initialize the phone's native miniapp engine.
jest.doMock("@mentra/crust", () => ({default: {}}))
const {localIdentity} = require("../local-service-bridge") as typeof import("../local-service-bridge")
const {signIn, signOut} = require("../data/account") as typeof import("../data/account")
const {configureHubSource} = require("../data/source") as typeof import("../data/source")
const {resetQueries} = require("../data/store") as typeof import("../data/store")
const {useFlagStore} = require("../data/dev-flags") as typeof import("../data/dev-flags")
const {
  captureDisplayContext, confirmDisplayInstall, confirmDisplayPermission, confirmDisplayUninstall,
  useInstalledDetail, useInstalledExperiences, useInstalledPermissions, useInstalledPrivacySummary,
} = require("../data/installed-display") as typeof import("../data/installed-display")

;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT: boolean}).IS_REACT_ACT_ENVIRONMENT = true
const storage = createMMKV({id: "aios.glass.installed-display"})
const originalFetch = globalThis.fetch
const trees: ReactTestRenderer[] = []
const camera = "aios.permission.camera"
const installed = {slug: "pill", name: "记得吃药", mode: "guardian", state: "running", status_line: "正在看药瓶", needs: "glasses", icon_url: "/pill.png"}
const mine = {schema_version: "v1alpha", realtime: [], guardian: [installed], activity_id: "do-not-store"}
const grants = [{permission: camera, name: "摄像头", purpose: "看到药瓶提醒", state: "this_time", in_use: true, last_used_at: 1234, token: "do-not-store"}]
const description = {schema_version: "v1alpha", ...installed, description: "看到药瓶时提醒吃药", developer: {developer_id: "dev_a", name: "作者", secret: "do-not-store"},
  reminders: ["不要抢话"], categories: ["生活"], wakes_when: ["看到药瓶"], permissions: grants,
  outputs: [{output_id: "private-output", text: "do-not-store"}], task: "do-not-store", prompt: "do-not-store"}
const summary = {schema_version: "v1alpha", items: [{slug: "pill", name: "记得吃药", kind: "experience", permissions: grants}]}
let user = "user_a"
let requests: string[] = []
let answer: (path: string) => unknown | Promise<unknown>
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}})
async function login(next: string) {user = next; await signIn("13800138000", "123456")}
const all = () => ({mine: useInstalledExperiences(), detail: useInstalledDetail("pill"), permissions: useInstalledPermissions("pill"), privacy: useInstalledPrivacySummary()})

async function probe<T>(hook: () => T) {
  let result!: T
  function Probe() {result = hook(); return null}
  let tree!: ReactTestRenderer
  await act(async () => {tree = create(React.createElement(Probe))})
  trees.push(tree)
  return {get: () => result, close: async () => {await act(async () => tree.unmount()); trees.splice(trees.indexOf(tree), 1)}}
}
async function coldStart() {
  await act(async () => {trees.splice(0).forEach(tree => tree.unmount())})
  resetQueries()
}
const stored = () => storage.getAllKeys().map(key => storage.getString(key) ?? "").join("\n")
const offline = () => {answer = () => {throw new TypeError("Network request failed")}}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => {resolve = yes})
  return {promise, resolve}
}

beforeEach(async () => {
  await signOut()
  resetQueries()
  storage.clearAll()
  requests = []
  answer = path => path.endsWith("/experiences") ? mine
    : path.endsWith("/permissions") ? grants : path.endsWith("/privacy/summary") ? summary : description
  globalThis.fetch = (async (input: unknown) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith("/auth/sign-in")) return ok({token: `token-${user}`, user: {user_id: user, phone: "13800138000"}})
    if (path.endsWith("/auth/sign-out")) return ok({ok: true})
    requests.push(path)
    const value = await answer(path)
    return value instanceof Response ? value : ok(value)
  }) as typeof fetch
  configureHubSource({kind: "http", baseUrl: "https://aios.test"})
  await login("user_a")
})
afterEach(async () => {
  await coldStart()
  // Avoid a real request while forgetting this test's session.
  answer = () => ({ok: true})
  await signOut()
  globalThis.fetch = originalFetch
  storage.clearAll()
})

test("cold offline screens retain only installation and permission display records", async () => {
  const live = await probe(all)
  expect(live.get().mine.cached).toBe(false)
  expect(live.get().mine.data?.guardian[0].state).toBe("running")
  expect(live.get().detail.data?.outputs.length).toBe(1)
  const saved = stored()
  expect(saved).not.toContain("do-not-store")
  expect(saved).not.toContain("private-output")
  expect(saved).not.toContain("status_line")
  expect(saved).not.toContain("in_use")
  expect(saved).not.toContain("token-user")
  await coldStart()
  offline()
  const cached = await probe(all)
  expect(cached.get().mine.cached).toBe(true)
  expect(cached.get().mine.data?.guardian[0]).toEqual({slug: "pill", name: "记得吃药", mode: "guardian", state: "installed", icon_url: "/pill.png"})
  expect(cached.get().detail.data?.outputs).toEqual([])
  expect(cached.get().detail.data?.status_line).toBeUndefined()
  expect(cached.get().permissions.data?.[0]).toMatchObject({state: "this_time", last_used_at: 1234})
  expect(cached.get().permissions.data?.[0].in_use).toBeUndefined()
  expect(cached.get().privacy.data?.items[0].permissions[0].state).toBe("this_time")
})

test("a failed refresh sanitizes prior successful in-memory runtime status", async () => {
  const screen = await probe(all)
  offline()
  await act(async () => {await Promise.all([screen.get().mine.reload(), screen.get().detail.reload(), screen.get().permissions.reload()])})
  expect(screen.get().mine.cached).toBe(true)
  expect(screen.get().mine.data?.guardian[0].state).toBe("installed")
  expect(screen.get().detail.cached).toBe(true)
  expect(screen.get().detail.data?.outputs).toEqual([])
  expect(screen.get().permissions.data?.[0].in_use).toBeUndefined()
})

test("fresh privacy summary keeps newly installed permissions when the cached directory is older", async () => {
  await probe(all)
  await coldStart()
  const freshSummary = {...summary, items: [...summary.items, {slug: "new-from-other-device", name: "新安装的作品", kind: "experience",
    permissions: [{permission: camera, name: "摄像头", state: "while_running"}]}]}
  // This screen gets an authoritative permission response without reloading
  // the older installation directory first.
  answer = () => freshSummary
  const online = await probe(useInstalledPrivacySummary)
  expect(online.get().data?.items.map(item => item.slug)).toContain("new-from-other-device")
  await coldStart()
  offline()
  const cached = await probe(useInstalledPrivacySummary)
  expect(cached.get().cached).toBe(true)
  expect(cached.get().data?.items.find(item => item.slug === "new-from-other-device")?.permissions[0].state).toBe("while_running")
})

test("the directory fills unseen detail and permissions without waiting for that request", async () => {
  const detailReply = deferred<unknown>()
  answer = path => path.endsWith("/experiences") ? mine : detailReply.promise
  const screen = await probe(useInstalledExperiences)
  expect(screen.get().data?.guardian[0].name).toBe("记得吃药")
  expect(screen.get().loading).toBe(false)
  expect(requests.filter(path => path.endsWith("/pill"))).toHaveLength(1)
  await act(async () => {detailReply.resolve(description); await detailReply.promise})
  await act(async () => {await screen.get().reload()})
  expect(requests.filter(path => path.endsWith("/pill"))).toHaveLength(1)
  await coldStart()
  offline()
  const restored = await probe(all)
  expect(restored.get().detail.data?.description).toBe("看到药瓶时提醒吃药")
  expect(restored.get().permissions.data?.[0].state).toBe("this_time")
})

test("accounts, backends and devices never restore another owner's records", async () => {
  await probe(all)
  await coldStart()
  await login("user_b")
  offline()
  const other = await probe(all)
  expect(other.get().mine.data).toBeUndefined()
  expect(other.get().permissions.data).toBeUndefined()
  await coldStart()
  await login("user_a")
  const own = await probe(useInstalledExperiences)
  expect(own.get().data?.guardian[0].slug).toBe("pill")
  await act(async () => {configureHubSource({kind: "http", baseUrl: "https://other.test"})})
  expect(own.get().data).toBeUndefined()
  await coldStart()
  configureHubSource({kind: "http", baseUrl: "https://AIOS.test:443/"})
  const identity = jest.spyOn(localIdentity, "get").mockReturnValue("another-device")
  try {
    const otherDevice = await probe(useInstalledExperiences)
    expect(otherDevice.get().data).toBeUndefined()
  } finally {identity.mockRestore()}
})

test("sign-out and 401 do not expose persistent records", async () => {
  const screen = await probe(all)
  answer = () => ok({error: "unauthorized"}, 401)
  await act(async () => {await screen.get().mine.reload(); await screen.get().detail.reload()})
  expect(screen.get().mine.data).toBeUndefined()
  expect(screen.get().detail.data).toBeUndefined()
  await act(async () => {await signOut()})
  expect(screen.get().permissions.data).toBeUndefined()
})

test("A to B to A rejects late responses and stale successful mutations", async () => {
  const late = deferred<unknown>()
  answer = () => late.promise
  const oldContext = captureDisplayContext()
  const screen = await probe(useInstalledExperiences)
  offline()
  await act(async () => {await login("user_b"); await login("user_a")})
  await act(async () => {late.resolve(mine); await late.promise; await screen.get().reload()})
  expect(screen.get().data).toBeUndefined()
  expect(stored()).toBe("")
  expect(confirmDisplayInstall(oldContext, {slug: "old", name: "旧成功回执", mode: "guardian"})).toBe(false)
})

test("successful empty directory and not-found remove related stale records", async () => {
  await probe(all)
  await coldStart()
  answer = () => ({schema_version: "v1alpha", realtime: [], guardian: []})
  const empty = await probe(useInstalledExperiences)
  expect(empty.get().data?.guardian).toEqual([])
  await coldStart()
  offline()
  const cleared = await probe(all)
  expect(cleared.get().mine.data?.guardian).toEqual([])
  expect(cleared.get().detail.data).toBeUndefined()
  expect(cleared.get().permissions.data).toBeUndefined()
  expect(cleared.get().privacy.data?.items).toEqual([])
  await coldStart()
  answer = path => path.endsWith("/experiences") ? mine : description
  const detailScreen = await probe(useInstalledDetail.bind(null, "pill"))
  answer = () => ok({error: "gone"}, 404)
  await act(async () => {await detailScreen.get().reload()})
  expect(detailScreen.get().data).toBeUndefined()
  expect(stored()).not.toContain("看到药瓶时提醒吃药")
})

test("not-found withdraws existing directory and permission data on other mounted screens", async () => {
  const screen = await probe(all)
  answer = path => path.endsWith("/pill") ? ok({error: "gone"}, 404) : Promise.reject(new TypeError("offline"))
  await act(async () => {await screen.get().detail.reload()})
  expect(screen.get().detail.data).toBeUndefined()
  expect(screen.get().mine.data?.guardian).toEqual([])
  expect(screen.get().permissions.data).toBeUndefined()
  expect(screen.get().privacy.data?.items).toEqual([])
  // The deletion invalidates once; repeated not-found replies cannot loop forever.
  expect(requests.filter(path => path.endsWith("/pill")).length).toBeLessThan(6)
})

test("late background hydration cannot recreate a successfully uninstalled entry", async () => {
  const pending = deferred<unknown>()
  answer = path => path.endsWith("/experiences") ? mine : pending.promise
  const screen = await probe(useInstalledExperiences)
  const context = captureDisplayContext()
  offline()
  await act(async () => {expect(confirmDisplayUninstall(context, "pill")).toBe(true); pending.resolve(description); await pending.promise})
  expect(screen.get().data?.guardian).toEqual([])
  expect(stored()).not.toContain("看到药瓶时提醒吃药")
})

test("confirmed uninstall prevents in-flight reads from restoring removed data", async () => {
  const screen = await probe(all)
  const pending = deferred<unknown>()
  answer = () => pending.promise
  let refresh!: Promise<void>
  await act(async () => {refresh = screen.get().mine.reload()})
  const context = captureDisplayContext()
  offline()
  await act(async () => {expect(confirmDisplayUninstall(context, "pill")).toBe(true); pending.resolve(mine); await refresh})
  expect(screen.get().mine.cached).toBe(true)
  expect(screen.get().mine.data?.guardian).toEqual([])
  expect(screen.get().detail.data).toBeUndefined()
  expect(screen.get().permissions.data).toBeUndefined()
  expect(screen.get().privacy.data?.items).toEqual([])
})

test("confirmed permission survives refresh failure and concurrent successful actions", async () => {
  const screen = await probe(all)
  const context = captureDisplayContext()
  offline()
  await act(async () => {
    expect(confirmDisplayPermission(context, "pill", camera, "not_allowed")).toBe(true)
    expect(confirmDisplayInstall(context, {slug: "new", name: "新作品", mode: "realtime"})).toBe(true)
  })
  expect(screen.get().permissions.cached).toBe(true)
  expect(screen.get().permissions.data?.[0].state).toBe("not_allowed")
  expect(screen.get().detail.data?.permissions[0].state).toBe("not_allowed")
  expect(screen.get().privacy.data?.items[0].permissions[0].state).toBe("not_allowed")
  expect(screen.get().mine.data?.realtime[0].slug).toBe("new")
})

test("a newly installed record fills its details without a successful directory refresh", async () => {
  const context = captureDisplayContext()
  answer = path => path.endsWith("/pill") ? description : Promise.reject(new TypeError("offline"))
  await act(async () => {expect(confirmDisplayInstall(context, {slug: "pill", name: "记得吃药", mode: "guardian"})).toBe(true)})
  await coldStart()
  offline()
  const screen = await probe(all)
  expect(screen.get().mine.data?.guardian[0].slug).toBe("pill")
  expect(screen.get().detail.data?.description).toBe("看到药瓶时提醒吃药")
})

test("successful permission confirmation can hydrate unseen details using the existing endpoint", async () => {
  answer = () => ({...description, permissions: [{...grants[0], state: "not_allowed"}]})
  await act(async () => {expect(confirmDisplayPermission(captureDisplayContext(), "pill", camera, "not_allowed")).toBe(true)})
  await coldStart()
  offline()
  const screen = await probe(useInstalledPermissions.bind(null, "pill"))
  expect(screen.get().data?.[0].state).toBe("not_allowed")
})

test("backend normalization shares only the same account and endpoint snapshot", async () => {
  await probe(all)
  await coldStart()
  offline()
  configureHubSource({kind: "http", baseUrl: "https://AIOS.test:443///"})
  const screen = await probe(useInstalledExperiences)
  expect(screen.get().data?.guardian[0].slug).toBe("pill")
})

test("fake source never restores an HTTP owner's persistent records", async () => {
  await probe(all)
  await coldStart()
  useFlagStore({get: key => key === "developer.unlocked.v1", set() {}, remove() {}})
  try {
    configureHubSource({kind: "fake", scenario: "offline"})
    const screen = await probe(all)
    expect(screen.get().mine.data).toBeUndefined()
    expect(screen.get().permissions.data).toBeUndefined()
    expect(screen.get().mine.cached).toBe(false)
    expect(captureDisplayContext().scope).toBeNull()
  } finally {useFlagStore(undefined)}
})

test("malformed persistent data is ignored instead of exposing invalid records", async () => {
  const context = captureDisplayContext()
  const key = `snapshot.v1:${context.scope}`
  storage.set(key, "{broken-json")
  offline()
  const screen = await probe(all)
  expect(screen.get().mine.data).toBeUndefined()
  await coldStart()
  storage.set(key, JSON.stringify({version: 1, experiences: {schema_version: "v1alpha", guardian: [null], realtime: []}, details: {pill: {permissions: "invalid"}}}))
  const invalid = await probe(all)
  expect(invalid.get().mine.data).toBeUndefined()
  expect(invalid.get().detail.data).toBeUndefined()
})
