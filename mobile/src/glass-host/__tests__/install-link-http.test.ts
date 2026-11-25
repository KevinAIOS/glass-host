/**
 * 安装测试版 over HTTP: the redeem route and how a refusal keeps its code.
 * Kept apart from install-link.test.ts: http.ts pulls the native LAN fetch, and
 * in a full run an earlier file that fails to load it (hub-data.test.ts, which
 * fails on stage3 already) leaves http.ts broken for every later importer.
 */
import {describe, expect, it, mock} from "bun:test"

// These tests pass their own fetcher; stub the native one before importing.
mock.module("../data/lan-fetch", () => ({lanFetch: () => Promise.reject(new Error("no LAN fetch in tests"))}))
const {HttpPhoneApi} = await import("../data/http")
const {EXPIRED_OR_USED, InstallLinkError, describeRedeemError} = await import("../data/install-link")

const TOKEN = "aB3_x-9QwErTyUiOpAsDfGhJ"

describe("安装测试版: redeem", () => {
  const respond = (status: number, body: unknown, calls: {url: string; init: RequestInit}[] = []) =>
    (async (url: string, init: RequestInit) => {
      calls.push({url, init})
      return {ok: status < 300, status, json: async () => body} as Response
    }) as unknown as typeof fetch
  it("posts to the phone route with the session token", async () => {
    const calls: {url: string; init: RequestInit}[] = []
    const installed = {
      slug: "tide",
      name: "潮汐",
      version: "0.2.0",
      channel: "cohort",
      product_id: "experience:tide",
      device_id: "d1",
    }
    const api = new HttpPhoneApi("http://aios.test:8000", () => "tok", respond(200, {ok: true, installed}, calls))
    expect(await api.redeemInstallLink(TOKEN)).toEqual({ok: true, installed})
    expect(calls[0].url).toBe(`http://aios.test:8000/api/v1/phone/install-links/${TOKEN}/redeem`)
    expect(calls[0].init.method).toBe("POST")
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok")
  })
  it("keeps the backend's code on a refusal", async () => {
    const api = new HttpPhoneApi(
      "http://aios.test",
      () => "tok",
      respond(410, {detail: {code: "INSTALL_LINK_EXPIRED", message: "安装码过期了"}}),
    )
    const error = await api.redeemInstallLink(TOKEN).catch((e) => e)
    expect(error).toBeInstanceOf(InstallLinkError)
    expect(error.code).toBe("INSTALL_LINK_EXPIRED")
    expect(error.message).toBe(EXPIRED_OR_USED)
  })
  it("turns a bodiless failure into an HTTP code", async () => {
    const api = new HttpPhoneApi("http://aios.test", undefined, respond(502, null))
    const error = await api.redeemInstallLink(TOKEN).catch((e) => e)
    expect(error.code).toBe("HTTP_502")
    expect(describeRedeemError(error)).toEqual({message: "没装上（502），稍后再试", retry: true})
  })
})
