import {expect, mock, test} from "bun:test"

// The API still makes and classifies the real request. Only native transport
// initialization is omitted; each test supplies its own HTTP response.
mock.module("@mentra/crust", () => ({default: {}}))
const {ApiError} = await import("../data/api")
const {HttpPhoneApi} = await import("../data/http")
const {requestError} = await import("../data/request-error")

const respond = (status: number, body: unknown) =>
  (async () => ({ok: status >= 200 && status < 300, status, json: async () => body}) as Response)
type Fetcher = ConstructorParameters<typeof HttpPhoneApi>[2]
async function failure(fetcher: Fetcher) {
  const api = new HttpPhoneApi("https://aios.test", () => "test-account-token", fetcher)
  try {
    await api.home()
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    return error as InstanceType<typeof ApiError>
  }
  throw new Error("Expected the HTTP read to fail")
}

test("an actual transport failure is reported as unavailable network", async () => {
  const error = await failure(async () => {throw new TypeError("Network request failed")})
  expect(error.code).toBe("offline")
  expect(requestError(error).title).toBe("连不上网")
})

test("only a top-level HTTP 401 asks the user to sign in", async () => {
  const error = await failure(respond(401, {detail: {code: "SESSION_EXPIRED", path: "/private/session/store"}}))
  expect(error.status).toBe(401)
  expect(requestError(error).title).toBe("请先登录")
  expect(JSON.stringify(requestError(error))).not.toContain("/private/session/store")
})

test("HTTP 403 is distinguished from network and sign-in errors", async () => {
  const error = await failure(respond(403, {error: {message: "Forbidden account", token: "internal-token"}}))
  expect(error.status).toBe(403)
  expect(requestError(error).title).toBe("没有访问权限")
  expect(JSON.stringify(requestError(error))).not.toContain("internal-token")
})

test("a server 500 containing CloudBase 401 stays a server failure", async () => {
  const error = await failure(respond(500, {
    detail: "CloudBase returned HTTP 401 ACCESS_TOKEN_INVALID from /opt/aios/private/credentials.json",
    cause: {status: 401, message: "ACCESS_TOKEN_INVALID"},
  }))
  expect(error.code).toBe("server")
  expect(error.status).toBe(500)
  const view = requestError(error)
  expect(view.title).toBe("服务暂时不可用")
  expect(JSON.stringify(view)).not.toContain("请先登录")
  expect(JSON.stringify(view)).not.toContain("连不上网")
  expect(JSON.stringify(view)).not.toContain("ACCESS_TOKEN_INVALID")
  expect(JSON.stringify(view)).not.toContain("credentials.json")
})

test("other HTTP server failures retain the server category", async () => {
  for (const status of [500, 502, 503, 504]) {
    const error = await failure(respond(status, {error: {message: "upstream failed"}}))
    expect(error.status).toBe(status)
    expect(requestError(error).title).toBe("服务暂时不可用")
  }
})

test("cached API errors cannot expose internal messages or infer auth from their text", () => {
  const error = new ApiError("CloudBase 401 ACCESS_TOKEN_INVALID /opt/aios/private.db bearer secret-value", "server", 500)
  const view = requestError(error)
  expect(view.title).toBe("服务暂时不可用")
  expect(view).toHaveProperty("body")
  expect(JSON.stringify(view)).not.toContain("CloudBase")
  expect(JSON.stringify(view)).not.toContain("private.db")
  expect(JSON.stringify(view)).not.toContain("secret-value")
})

test("transport timeout copy comes from the network category rather than raw internal text", () => {
  const error = new ApiError("连不上后端（12 秒没响应） https://private-host:8443/api?token=secret-value", "offline")
  const view = requestError(error)
  expect(view.title).toBe("连不上网")
  expect(JSON.stringify(view)).not.toContain("private-host")
  expect(JSON.stringify(view)).not.toContain("secret-value")
})
