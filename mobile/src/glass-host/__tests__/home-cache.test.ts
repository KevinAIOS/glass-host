import React from "react"
import {createMMKV} from "react-native-mmkv"

import {signIn, signOut} from "../data/account"
import {useHomeDisplay, type HomeDisplayQuery} from "../data/home-cache"
import {configureHubSource, hubSource} from "../data/source"
import {resetQueries} from "../data/store"
import type {Home} from "../data/types"

let mockDeviceId = "device-a"
jest.mock("../local-service-bridge", () => ({
  localIdentity: {get: () => mockDeviceId},
  setLocalMiniappAccount: jest.fn(),
}))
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

type Renderer = {unmount(): void; update(element: React.ReactElement): void}
const {act, create} = require("../../../node_modules/react-test-renderer") as {
  act(callback: () => void | Promise<void>): Promise<void>
  create(element: React.ReactElement): Renderer
}
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT: boolean}).IS_REACT_ACT_ENVIRONMENT = true
const storage = createMMKV({id: "aios.glass.home-display"})
const originalFetch = globalThis.fetch
const trees: Renderer[] = []
let user = "user-a"
let requests: string[] = []
let answer: () => Promise<unknown> | unknown
const home: Home = {
  schema_version: "v1alpha",
  device: {state: "connected", name: "测试眼镜", battery_pct: 83},
  needs_you: {count: 1, items: [{item_id: "permission-a", experience_name: "记得吃药", question: "允许相机？", created_at: 1000}]},
  happening: [{slug: "running-a", name: "上一次正在运行", mode: "realtime", started_at: 1000, status_line: "不应写入缓存"}],
  guarding: [{slug: "pill", name: "记得吃药", mode: "guardian", state: "enabled", trigger_summary: "看到药瓶时"}],
  recent: [{text: "上一次提醒", experience_name: "记得吃药", at: 2000, output_id: "output-a"}],
}
const response = (body: unknown, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => body}) as Response
async function login(next: string) {user = next; await signIn("13800138000", "123456")}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {resolve = done})
  return {promise, resolve}
}
async function probe() {
  let result!: HomeDisplayQuery
  const renders: HomeDisplayQuery[] = []
  function Probe() {result = useHomeDisplay(); renders.push(result); return null}
  let tree!: Renderer
  await act(async () => {tree = create(React.createElement(Probe))})
  trees.push(tree)
  return {get: () => result, first: () => renders[0], render: async () => {await act(async () => {tree.update(React.createElement(Probe))})}}
}
async function coldStart() {
  await act(async () => {trees.splice(0).forEach(tree => tree.unmount())})
  resetQueries()
}

beforeEach(async () => {
  mockDeviceId = "device-a"
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith("/auth/sign-in")) return response({token: `token-${user}`, user: {user_id: user, phone: "13800138000"}})
    if (path.endsWith("/auth/sign-out")) return response({ok: true})
    requests.push(path)
    const value = await answer()
    return value && typeof value === "object" && "json" in value ? value as Response : response(value)
  }) as unknown as typeof fetch
  await signOut()
  resetQueries()
  storage.clearAll()
  requests = []
  answer = () => home
  configureHubSource({kind: "http", baseUrl: "https://aios.test"})
  await login("user-a")
})
afterEach(async () => {
  await coldStart()
  await signOut()
  storage.clearAll()
  globalThis.fetch = originalFetch
})

test("cold Home synchronously restores all display sections except Activities, then replaces them from one request", async () => {
  await probe()
  expect(requests).toEqual(["/api/v1/phone/home"])
  const saved = storage.getAllKeys().map(key => storage.getString(key)).join("\n")
  expect(saved).not.toContain("running-a")
  expect(saved).not.toContain("测试眼镜")
  expect(saved).not.toContain("token-user")
  await coldStart()
  const pending = deferred<unknown>()
  answer = () => pending.promise
  requests = []
  const cold = await probe()
  expect(cold.first().cached).toBe(true)
  expect(cold.first().data).toMatchObject({needs_you: home.needs_you, guarding: home.guarding, recent: home.recent, happening: []})
  expect(requests).toEqual(["/api/v1/phone/home"])
  const fresh: Home = {...home, needs_you: {count: 0, items: []}, recent: [{text: "新提醒", experience_name: "记得吃药", at: 3000}]}
  await act(async () => {pending.resolve(fresh); await pending.promise})
  expect(cold.get().cached).toBe(false)
  expect(cold.get().data).toEqual(fresh)
})

test("a failed refresh retains the cached page and its error without restoring previous Activities", async () => {
  const live = await probe()
  answer = () => {throw new TypeError("Network request failed")}
  await act(async () => {await live.get().reload()})
  expect(live.get().cached).toBe(true)
  expect(live.get().error?.code).toBe("offline")
  expect(live.get().data).toMatchObject({needs_you: home.needs_you, guarding: home.guarding, recent: home.recent, happening: []})
  await coldStart()
  const cold = await probe()
  expect(cold.first().data?.guarding).toEqual(home.guarding)
  expect(cold.get().error?.code).toBe("offline")
})

test("another account, backend or local identity cannot read the saved page", async () => {
  await probe()
  await coldStart()
  await login("user-b")
  answer = () => {throw new TypeError("Network request failed")}
  const otherAccount = await probe()
  expect(otherAccount.first().data).toBeUndefined()
  expect(otherAccount.get().data).toBeUndefined()
  await coldStart()
  await login("user-a")
  configureHubSource({kind: "http", baseUrl: "https://another.test"})
  const otherBackend = await probe()
  expect(otherBackend.first().data).toBeUndefined()
  expect(otherBackend.get().data).toBeUndefined()
  await coldStart()
  configureHubSource({kind: "http", baseUrl: "https://aios.test"})
  mockDeviceId = "device-b"
  const otherDevice = await probe()
  expect(otherDevice.first().data).toBeUndefined()
  expect(otherDevice.get().data).toBeUndefined()
})

test("an old account response cannot populate or overwrite the new account page", async () => {
  const pending = deferred<unknown>()
  answer = () => pending.promise
  const screen = await probe()
  await act(async () => {await login("user-b")})
  const next: Home = {...home, guarding: [{slug: "other", name: "另一账号", mode: "guardian", state: "installed"}]}
  answer = () => next
  await act(async () => {await screen.get().reload()})
  await act(async () => {pending.resolve(home); await pending.promise})
  expect(screen.get().data).toEqual(next)
  await coldStart()
  answer = () => {throw new TypeError("Network request failed")}
  const cold = await probe()
  expect(cold.first().data?.guarding).toEqual(next.guarding)
})

test("an unauthorized response hides stored display data and malformed cache is ignored", async () => {
  const screen = await probe()
  answer = () => response({}, 401)
  await act(async () => {await screen.get().reload()})
  expect(screen.get().data).toBeUndefined()
  await coldStart()
  for (const key of storage.getAllKeys()) storage.set(key, '{"version":1,"home":{"schema_version":"v1alpha","guarding":null}}')
  answer = () => {throw new TypeError("Network request failed")}
  const cold = await probe()
  expect(cold.first().data).toBeUndefined()
})

test("recent maps an existing Home response without another Home request", async () => {
  requests = []
  expect(await hubSource().extras.recent(home)).toEqual([{text: "上一次提醒", meta: "记得吃药", at: 2000, outputId: "output-a"}])
  expect(await hubSource().extras.recent()).toEqual([])
  expect(requests).toEqual([])
})
