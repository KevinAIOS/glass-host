import {afterEach, expect, test} from "bun:test"
import {Response as RNResponse} from "../../node_modules/whatwg-fetch/dist/fetch.umd.js"
import {createBackgroundFetch, type RuntimeJsonHttpPort} from "./background-fetch"

type Reply = Awaited<ReturnType<RuntimeJsonHttpPort["requestRuntimeJson"]>>
const originalTimer = globalThis.setTimeout
let timerCalls = 0
const freezeTimers = () => {
  timerCalls = 0
  globalThis.setTimeout = (() => {timerCalls++; return 1}) as unknown as typeof setTimeout
}
const flush = async () => {for (let i = 0; i < 20; i++) await Promise.resolve()}
afterEach(() => {globalThis.setTimeout = originalTimer})
function fixture() {
  const calls: {id: string; url: string; method: string; headers: Record<string, string>; body: string | null; redirect: string}[] = []
  const cancellations: string[] = []
  let resolve!: (reply: Reply) => void, reject!: (error: Error) => void
  const native: RuntimeJsonHttpPort = {
    requestRuntimeJson(id, url, method, headers, body, redirect) {
      calls.push({id, url, method, headers, body, redirect})
      return new Promise((yes, no) => {resolve = yes; reject = no})
    },
    // Deliberately do NOT settle the native promise: cancellation can beat native
    // registration or race a late body. The adapter must settle independently.
    cancelRuntimeJson(id) {cancellations.push(id)},
  }
  return {fetch: createBackgroundFetch(native), calls, cancellations,
    complete(overrides: Partial<Reply> = {}) {resolve({status: 200, statusText: "OK", url: "https://example.test/route",
      headers: {"content-type": "application/json", "x-trace-id": "response-1"}, body: '{"route":"assistant"}', ...overrides})},
    fail(message: string) {reject(new Error(message))}}
}
const init = {method: "POST", headers: {Authorization: "Bearer test-token", "Content-Type": "application/json"}, body: '{"deliver":false}'}

test("whole native JSON response settles while ordinary timers are frozen", async () => {
  freezeTimers()
  const f = fixture()
  let result: unknown
  const pending = f.fetch("https://example.test/route", init).then(async response => {
    expect(response.status).toBe(200)
    expect(response.headers.get("x-trace-id")).toBe("response-1")
    expect(response.url).toBe("https://example.test/route")
    result = await response.json()
  })
  expect(f.calls[0]).toMatchObject(init)
  f.complete()
  await flush()
  expect(result).toEqual({route: "assistant"})
  expect(timerCalls).toBe(0)
  await pending
})

test("HTTP failure preserves response status, headers and JSON", async () => {
  freezeTimers()
  const f = fixture()
  const pending = f.fetch("https://example.test/route", init)
  f.complete({status: 403, statusText: "Forbidden", body: '{"error":"forbidden"}'})
  const response = await pending
  expect(response.ok).toBe(false)
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({error: "forbidden"})
  expect(timerCalls).toBe(0)
})

test("abort settles even if native body or registration never settles and ignores a late success", async () => {
  freezeTimers()
  const f = fixture(), abort = new AbortController()
  let failure: unknown, successes = 0
  const pending = f.fetch("https://example.test/route", {...init, signal: abort.signal}).then(() => {successes++}, error => {failure = error})
  abort.abort()
  await flush()
  expect(f.cancellations).toEqual([f.calls[0]!.id])
  expect((failure as Error).name).toBe("AbortError")
  f.complete()
  await flush()
  expect(successes).toBe(0)
  expect(timerCalls).toBe(0)
  await pending
})

test("already aborted input dispatches no native request", async () => {
  freezeTimers()
  const f = fixture(), abort = new AbortController()
  abort.abort()
  await expect(f.fetch("https://example.test/route", {...init, signal: abort.signal})).rejects.toThrow("aborted")
  expect(f.calls).toHaveLength(0)
})

test("native body/transport failure rejects without exposing partial data", async () => {
  freezeTimers()
  const f = fixture()
  const pending = f.fetch("https://example.test/route", init)
  f.fail("Response body truncated")
  await expect(pending).rejects.toThrow("Response body truncated")
  expect(timerCalls).toBe(0)
})

test("redirect:error is forwarded and rejection is never retried", async () => {
  const f = fixture()
  const pending = f.fetch("https://example.test/route", {...init, redirect: "error"})
  expect(f.calls[0]!.redirect).toBe("error")
  f.fail("Runtime HTTP redirect rejected")
  await expect(pending).rejects.toThrow("redirect rejected")
  expect(f.calls).toHaveLength(1)
})

test("unsupported options and old native binaries fail closed", async () => {
  const f = fixture()
  await expect(f.fetch("https://example.test/route", {...init, redirect: "manual"} as never)).rejects.toThrow("Unsupported")
  await expect(f.fetch("https://example.test/route", {...init, credentials: "include"} as never)).rejects.toThrow("Unsupported")
  await expect(createBackgroundFetch({} as RuntimeJsonHttpPort)("https://example.test/route", init)).rejects.toThrow("unavailable")
  expect(f.calls).toHaveLength(0)
})

test("completed responses release abort ownership and empty HTTP responses retain standard body rules", async () => {
  const f = fixture(), abort = new AbortController()
  const pending = f.fetch("https://example.test/route", {...init, signal: abort.signal})
  f.complete({status: 204, body: ""})
  const response = await pending
  abort.abort()
  expect(f.cancellations).toHaveLength(0)
  expect(response.status).toBe(204)
  expect(await response.text()).toBe("")
})

test("React Native Response reads the completed native body without a timer hop", async () => {
  const originalResponse = globalThis.Response
  try {
    globalThis.Response = RNResponse as typeof Response
    freezeTimers()
    const f = fixture()
    const pending = f.fetch("https://example.test/route", init)
    f.complete()
    const response = await pending
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({route: "assistant"})
    expect(timerCalls).toBe(0)
  } finally {globalThis.Response = originalResponse}
})


test("report diagnostics correlate native ID and frame without logging payload or credentials", async () => {
  const rows: unknown[][] = [], saved = console.info
  console.info = (...args: unknown[]) => {rows.push(args)}
  try {
    const f = fixture()
    const pending = f.fetch("https://example.test/api/v1/phone/perception/realtime-node/report?secret=hidden", {
      ...init, body: '{"frame":{"id":"phone-42","jpeg":"PRIVATE_IMAGE"}}',
    })
    f.complete()
    await pending
    expect(rows.map(row => (row[1] as {phase: string}).phase)).toEqual(["invoke", "native_completion", "response_ready"])
    for (const row of rows) expect(row[1]).toMatchObject({id: f.calls[0]!.id, frame_id: "phone-42"})
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_IMAGE")
    expect(JSON.stringify(rows)).not.toContain("test-token")
    expect(JSON.stringify(rows)).not.toContain("hidden")
  } finally {console.info = saved}
})
