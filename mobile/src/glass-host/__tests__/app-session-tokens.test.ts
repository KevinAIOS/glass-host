import {describe, expect, test} from "bun:test"
import {HubAppSessionTokens, PLACEHOLDER_TTL_MS} from "../app-session-tokens"

function harness(opts: {signedIn?: boolean; base?: string; reply?: (n: number) => Response | Promise<Response>} = {}) {
  let now = 1_000_000
  let calls = 0
  const requests: Array<{url: string; body: unknown; auth: string | undefined}> = []
  const tokens = new HubAppSessionTokens({
    random: () => `r${++calls}`,
    now: () => now,
    hubToken: () => (opts.signedIn === false ? undefined : "hub-token"),
    deviceId: () => "aios-local-00000000000000000000000000000001",
    baseUrl: () => (opts.base === "" ? undefined : opts.base ?? "http://backend:8000/"),
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({url, body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>)?.Authorization})
      if (opts.reply) return opts.reply(requests.length)
      return new Response(JSON.stringify({ok: true, token: "aios-app-abc", expires_at: (now + 86_400_000) / 1000, user_id: "usr_1"}), {status: 200})
    }) as typeof fetch,
  })
  return {tokens, requests, tick: (ms: number) => (now += ms), now: () => now}
}

describe("HubAppSessionTokens", () => {
  test("first issue is a placeholder, the exchanged token arrives on the next issue", async () => {
    const {tokens, requests, tick} = harness()
    const session = {}
    const first = tokens.issue("local.aios.notes", session, "local-id")
    expect(first.token.startsWith("aios-session-")).toBe(true)
    expect(first.expiresAt - 1_000_000).toBe(PLACEHOLDER_TTL_MS)
    expect(tokens.validate(first.token, "local.aios.notes", session)).toBe(true)
    await tokens.exchange("local.aios.notes")
    expect(requests).toEqual([{url: "http://backend:8000/api/v1/phone/auth/app-token", body: {
      package_name: "local.aios.notes", device_id: "aios-local-00000000000000000000000000000001",
    }, auth: "Bearer hub-token"}])
    tick(1000)
    const second = tokens.issue("local.aios.notes", session, "local-id")
    expect(second.token).toBe("aios-app-abc")
    expect(second.userId).toBe("usr_1")
    expect(second.issuer).toBe("aios-local-host")
    expect(tokens.validate(second.token, "local.aios.notes", session)).toBe(true)
    expect(tokens.validate(second.token, "local.aios.notes", {})).toBe(false)
    expect(tokens.validate(second.token, "local.aios.insight", session)).toBe(false)
    expect(tokens.status()).toEqual([{packageName: "local.aios.notes", expiresAt: 1_000_000 + 86_400_000}])
  })

  test("not signed in or fake source: placeholder only, no request", async () => {
    for (const h of [harness({signedIn: false}), harness({base: ""})]) {
      const auth = h.tokens.issue("local.aios.notes", {}, "local-id")
      await h.tokens.exchange("local.aios.notes")
      expect(auth.token.startsWith("aios-session-")).toBe(true)
      expect(h.requests).toEqual([])
    }
  })

  test("still-valid App token stays usable while renewal starts", async () => {
    const {tokens, tick} = harness()
    await tokens.exchange("local.aios.notes")
    tick(86_400_000 - 120_000)
    expect(tokens.issue("local.aios.notes", {}, "local-id").token).toBe("aios-app-abc")
  })

  test("a failing backend is retried at most every 30 seconds", async () => {
    const {tokens, requests, tick} = harness({reply: () => new Response("nope", {status: 500})})
    tokens.issue("local.aios.notes", {}, "u")
    await tokens.exchange("local.aios.notes")
    tokens.issue("local.aios.notes", {}, "u")
    await tokens.exchange("local.aios.notes")
    expect(requests.length).toBe(1)
    tick(31_000)
    tokens.issue("local.aios.notes", {}, "u")
    await tokens.exchange("local.aios.notes")
    expect(requests.length).toBe(2)
  })

  test("forget drops the exchanged tokens after sign-out", async () => {
    const {tokens, tick} = harness()
    const session = {}
    tokens.issue("local.aios.notes", session, "u")
    await tokens.exchange("local.aios.notes")
    tokens.forget()
    tick(60_000)
    expect(tokens.issue("local.aios.notes", session, "u").token.startsWith("aios-session-")).toBe(true)
  })
})
