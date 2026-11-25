import {describe, expect, it, mock} from "bun:test"
import {FakePhoneApi} from "../data/fake"

// Native transport is outside these tests; requests use the injected fetcher.
mock.module("@mentra/crust", () => ({default: {}}))
const {HttpPhoneApi} = await import("../data/http")

describe("this-run sensory permission", () => {
  it("posts this_time unchanged and preserves a backend 409 explanation", async () => {
    const requests: {url: string; body: unknown}[] = []
    const denied = {ok: false as const, error: {code: "aios.error.permission_denied" as const, message: "这个 Experience 当前没有正在进行的运行，暂时不能选择“只在这次”。", retryable: false}}
    const api = new HttpPhoneApi("https://example.test", () => "session", async (url, init) => {
      requests.push({url: String(url), body: JSON.parse(String(init?.body))})
      return Response.json(denied, {status: 409})
    })
    expect(await api.setPermission("meeting-notes", "aios.permission.microphone", "this_time")).toEqual(denied)
    expect(requests).toEqual([{url: "https://example.test/api/v1/phone/experiences/meeting-notes/permissions/aios.permission.microphone",
      body: {schema_version: "v1alpha", state: "this_time"}}])
  })

  it("does not turn an unstructured server failure into a successful action", async () => {
    const api = new HttpPhoneApi("https://example.test", undefined, async () => Response.json({message: "error"}, {status: 500}))
    await expect(api.setPermission("meeting-notes", "aios.permission.microphone", "this_time")).rejects.toThrow("服务出错了（500）")
  })

  it("the fake source keeps the current run grant and revokes it when that run stops", async () => {
    const api = new FakePhoneApi()
    await api.setPermission("meeting-notes", "aios.permission.microphone", "this_time")
    expect((await api.permissions("meeting-notes")).find((p) => p.permission === "aios.permission.microphone")?.state).toBe("this_time")
    expect((await api.consents("meeting-notes")).find((p) => p.resource === "aios.permission.microphone")?.state).toBe("this_time")
    await api.stop("meeting-notes", true)
    expect((await api.permissions("meeting-notes")).find((p) => p.permission === "aios.permission.microphone")?.state).toBe("not_allowed")
  })

  it("the fake source never turns this_time into a lasting grant when no run exists", async () => {
    const api = new FakePhoneApi()
    const before = (await api.permissions("social-assist")).find((p) => p.permission === "aios.permission.microphone")?.state
    await expect(api.setPermission("social-assist", "aios.permission.microphone", "this_time")).rejects.toThrow("没有正在进行的工作")
    expect((await api.permissions("social-assist")).find((p) => p.permission === "aios.permission.microphone")?.state).toBe(before)
    await expect(api.answer("ask_prm001", {schema_version: "v1alpha", item_id: "ask_prm001", kind: "permission", outcome: "answered", at: Date.now(), granted: true, lasts: "this_time"})).rejects.toThrow("没有正在进行的工作")
    expect((await api.inbox()).some((i) => i.item_id === "ask_prm001")).toBe(true)
  })

  it("the fake source clears this-run permission on connection changes", async () => {
    const api = new FakePhoneApi()
    await api.setPermission("meeting-notes", "aios.permission.microphone", "this_time")
    api.setDevice({state: "nearby_unreachable"})
    api.setDevice({state: "connected"})
    expect((await api.permissions("meeting-notes")).find((p) => p.permission === "aios.permission.microphone")?.state).toBe("not_allowed")
  })
})
