import {FakePhoneApi} from "../data/fake"
import {HttpPhoneApi} from "../data/http"
import {configureHubSource, hubSource} from "../data/source"
import {runAction} from "../data/store"
import {hubNavigate, initialHubNav} from "../screens/routes"
import type {ActionResult} from "../data/types"

const NOW = new Date(2026, 8, 21, 15, 20).getTime()
const fake = () => new FakePhoneApi({now: () => NOW})

describe("hub navigation", () => {
  it("opens a tab's root when returning to it, while page back stays within the current tab", () => {
    let s = initialHubNav()
    s = hubNavigate(s, {type: "push", route: {name: "my-experiences"}})
    s = hubNavigate(s, {type: "tab", tab: "market"})
    s = hubNavigate(s, {type: "push", route: {name: "market-experience", slug: "home-cook"}})
    expect(s.stacks.experiences.map((r) => r.name)).toEqual(["home", "my-experiences"])
    expect(s.stacks.market.map((r) => r.name)).toEqual(["market", "market-experience"])
    s = hubNavigate(s, {type: "back"})
    expect(s.stacks.market).toEqual([{name: "market"}])
    s = hubNavigate(s, {type: "push", route: {name: "market-experience", slug: "home-cook"}})
    s = hubNavigate(s, {type: "tab", tab: "apps"})
    s = hubNavigate(s, {type: "push", route: {name: "app", appId: "clock"}})
    s = hubNavigate(s, {type: "tab", tab: "market"})
    expect(s.stacks.market).toEqual([{name: "market"}])
    s = hubNavigate(s, {type: "tab", tab: "apps"})
    expect(s.stacks.apps).toEqual([{name: "apps"}])
    s = hubNavigate(s, {type: "tab", tab: "experiences"})
    expect(s.stacks.experiences).toEqual([{name: "home"}])
    s = hubNavigate(s, {type: "push", route: {name: "my-experiences"}})
    s = hubNavigate(s, {type: "tab", tab: "experiences"})
    expect(s.stacks.experiences).toEqual([{name: "home"}])
    expect(hubNavigate(s, {type: "push", route: {name: "home"}})).toBe(s)
    s = hubNavigate(s, {type: "root", tab: "experiences"})
    expect(s.tab).toBe("experiences")
    expect(s.stacks.experiences).toEqual([{name: "home"}])
  })
})

describe("FakePhoneApi follows the phone contract rules", () => {
  it("home: needs_you shows at most 3, guarding lists only enabled guardians, happening is running", async () => {
    const home = await fake().home()
    expect(home.schema_version).toBe("v1alpha")
    expect(home.needs_you.items.length).toBeLessThanOrEqual(3)
    expect(home.needs_you.count).toBeGreaterThanOrEqual(home.needs_you.items.length)
    expect(home.guarding.every((g) => g.mode === "guardian" && g.state === "enabled")).toBe(true)
    expect(home.happening.map((r) => r.slug)).toEqual(["meeting-notes"])
    expect(home.guarding.find((g) => g.slug === "social-assist")).toMatchObject({needs: "permission"})
    expect(home.guarding.find((g) => g.slug === "social-assist")?.trigger_summary).toBeUndefined()
  })
  it("realtime: at most one on; swapping a working one needs confirmation", async () => {
    const api = fake()
    const first = await api.setEnabled("social-assist-live", true)
    expect(first.ok).toBe(false)
    expect(first).toMatchObject({needs_confirm: {title: "换成社交辅助？", action_label: "换"}})
    expect((await api.setEnabled("social-assist-live", true, true)).ok).toBe(true)
    const mine = await api.experiences()
    expect(mine.realtime.filter((r) => r.state !== "installed").map((r) => r.slug)).toEqual(["social-assist-live"])
    // Idle: swap directly, no question.
    expect((await api.setEnabled("flight-helper", true)).ok).toBe(true)
  })
  it("stop asks first, then the card goes and the decision question arrives", async () => {
    const api = fake()
    expect(await api.stop("meeting-notes")).toMatchObject({ok: false, needs_confirm: {action_label: "停下"}})
    expect(await api.stop("meeting-notes", true)).toEqual({ok: true})
    const home = await api.home()
    expect(home.happening).toEqual([])
    expect(home.needs_you.items[0].question).toBe("刚才那段要记成决定吗？")
  })
  it("revoking a permission in use asks first and stops the Experience", async () => {
    const api = fake()
    const r = await api.setPermission("meeting-notes", "aios.permission.microphone", "not_allowed")
    expect(r).toMatchObject({needs_confirm: {title: "收回麦克风？", action_label: "收回"}})
    await api.setPermission("meeting-notes", "aios.permission.microphone", "not_allowed", true)
    expect((await api.experience("meeting-notes")).state).toBe("enabled")
  })
  it("answering a permission question grants it and clears 要你授权", async () => {
    const api = fake()
    await api.answer("ask_prm001", {schema_version: "v1alpha", item_id: "ask_prm001", kind: "permission", outcome: "answered", at: NOW, granted: true, lasts: "until_uninstall"})
    const home = await api.home()
    expect(home.guarding.find((g) => g.slug === "social-assist")?.trigger_summary).toBe("遇到见过的人")
    expect(home.needs_you.items.some((i) => i.item_id === "ask_prm001")).toBe(false)
  })
  it("reader returns every cited entry; a deleted one is null (依据已删除)", async () => {
    const reader = await fake().asset("out_7Hc2Qa9Z")
    expect(reader.cited.ent_note01).toBeNull()
    expect(reader.cited.ent_evd001).toMatchObject({kind: "evidence"})
    const report = await fake().asset("out_rev0001")
    expect(Object.values(report.cited).every(Boolean)).toBe(true)
  })
  it("assets: filter by format and search inside bodies; delete asks first", async () => {
    const api = fake()
    expect((await api.assets({format: "gallery"})).items.every((i) => i.format === "gallery")).toBe(true)
    const hits = await api.assets({q: "白板"})
    expect(hits.items.map((i) => i.output_id)).toEqual(expect.arrayContaining(["out_gal0001", "out_rev0001"]))
    expect(await api.deleteAsset("out_rev0001")).toMatchObject({needs_confirm: {title: "删掉「设计评审纪要」？"}})
    await api.deleteAsset("out_rev0001", true)
    expect((await api.assets()).items.some((i) => i.output_id === "out_rev0001")).toBe(false)
  })
  it("market marks missing capabilities but still allows install", async () => {
    const api = new FakePhoneApi({now: () => NOW, scenario: "lite-glasses"})
    const page = await api.market({category: "生活"})
    expect(page.items.find((c) => c.slug === "home-cook")).toMatchObject({device_fit: "missing_capability", missing: ["camera"]})
    expect((await api.install("prd_cook01")).ok).toBe(true)
  })
  it("offline scenario fails reads with code offline", async () => {
    await expect(new FakePhoneApi({scenario: "offline"}).home()).rejects.toMatchObject({code: "offline"})
  })
})

describe("runAction", () => {
  const confirm = {title: "关掉会议理解？", message: "…", action_label: "关掉"}
  it("shows the backend's confirmation and retries with confirmed=true", async () => {
    const calls: boolean[] = []
    const call = async (confirmed: boolean): Promise<ActionResult> => {
      calls.push(confirmed)
      return confirmed ? {ok: true} : {ok: false, needs_confirm: confirm}
    }
    const shown: string[] = []
    const ok = await runAction(call, {confirm: async (s) => (shown.push(s.title), true), fail: () => {}})
    expect(ok).toBe(true)
    expect(calls).toEqual([false, true])
    expect(shown).toEqual(["关掉会议理解？"])
  })
  it("does nothing more when the user cancels", async () => {
    const calls: boolean[] = []
    const ok = await runAction(async (c) => (calls.push(c), {ok: false, needs_confirm: confirm}), {confirm: async () => false, fail: () => {}})
    expect(ok).toBe(false)
    expect(calls).toEqual([false])
  })
})

describe("HttpPhoneApi", () => {
  const calls: {url: string; init: RequestInit}[] = []
  const respond = (status: number, body: unknown) =>
    (async (url: string, init: RequestInit) => {
      calls.push({url, init})
      return {ok: status < 300, status, json: async () => body} as Response
    }) as unknown as typeof fetch
  beforeEach(() => (calls.length = 0))
  it("maps routes, query and body to /api/v1/phone with the session token", async () => {
    const api = new HttpPhoneApi("http://aios.test:8000", () => "tok", respond(200, {ok: true}))
    await api.stop("meeting-notes", true)
    await api.setPermission("meeting-notes", "aios.permission.microphone", "while_running")
    expect(calls[0].url).toBe("http://aios.test:8000/api/v1/phone/experiences/meeting-notes/stop?confirmed=true")
    expect(calls[0].init.method).toBe("POST")
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok")
    expect(calls[1].url).toBe("http://aios.test:8000/api/v1/phone/experiences/meeting-notes/permissions/aios.permission.microphone")
    expect(JSON.parse(String(calls[1].init.body))).toEqual({schema_version: "v1alpha", state: "while_running"})
  })
  it("keeps the Experience's backend model and voice labels, without inventing a device default", async () => {
    const previousFetch = globalThis.fetch
    const previousConfig = hubSource().config
    const detail = await fake().marketDetail("home-cook")
    try {
      for (const [runtime, expected] of [
        [{model: "通义千问", voice: "晴儿", model_source: "developer", voice_source: "developer"}, [["模型", "通义千问"], ["声音", "晴儿"]]],
        [{model: "豆包（默认）", voice: "小何 2.0（默认）"}, [["模型", "豆包（默认）"], ["声音", "小何 2.0（默认）"]]],
        [undefined, []],
        [{model: 42, voice: null}, []],
      ] as const) {
        globalThis.fetch = respond(200, {schema_version: "v1alpha", card: detail.card,
          description: detail.description, reminders: [], outputs: [], permissions: [], runtime})
        configureHubSource({kind: "http", baseUrl: "http://aios.test:8000"})
        expect((await hubSource().extras.marketDetail("home-cook")).runtime).toEqual(expected)
      }
    } finally {
      globalThis.fetch = previousFetch
      configureHubSource(previousConfig)
    }
  })
  it("uninstalls an Experience through the platform installation route after confirmation", async () => {
    const api = new HttpPhoneApi("http://aios.test:8000", () => "tok", respond(200, {removed: true}))
    expect(await api.uninstall("continuous-shopping")).toMatchObject({needs_confirm: {action_label: "卸载"}})
    expect(calls).toHaveLength(0)
    expect(await api.uninstall("continuous-shopping", true)).toEqual({ok: true})
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("http://aios.test:8000/api/v1/platform/products/experience%3Acontinuous-shopping/installation")
    expect(calls[0].init.method).toBe("DELETE")
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok")
  })
  it("returns the ActionResult carried by a 422", async () => {
    const body = {ok: false, error: {code: "invalid", message: "bad", path: "/state"}}
    const api = new HttpPhoneApi("http://aios.test", undefined, respond(422, body))
    expect(await api.answer("ask_x", {} as never)).toEqual(body)
  })
  it("rejects a read model without schema_version", async () => {
    const api = new HttpPhoneApi("http://aios.test", undefined, respond(200, {}))
    await expect(api.home()).rejects.toMatchObject({code: "invalid"})
  })
  it("reads the bundled miniapps from the platform catalog", async () => {
    const products = [
      {slug: "mentra-captions", name: "实时字幕", summary: "字幕显示在眼镜上。", categories: ["精选", "无障碍"],
       installed: true, permission_details: [{name: "麦克风", description: "听你说话"}]},
      {slug: "mentra-recorder", name: "录音", summary: "录到手机上。", categories: ["办公"], installed: true},
    ]
    const api = new HttpPhoneApi("http://aios.test", () => "tok", respond(200, {products}))
    expect(await api.apps()).toHaveLength(2)
    expect(calls[0].url).toBe("http://aios.test/api/v1/platform/catalog?kind=app")
  })
  it("reads the platform's string categories", async () => {
    const api = new HttpPhoneApi("http://aios.test", undefined, respond(200, {categories: ["办公", "生活"]}))
    expect(await api.categories()).toEqual(["办公", "生活"])
  })
  it("turns a network failure into offline", async () => {
    const api = new HttpPhoneApi("http://aios.test", undefined, (async () => {
      throw new TypeError("Network request failed")
    }) as unknown as typeof fetch)
    await expect(api.market()).rejects.toMatchObject({code: "offline"})
  })
})

describe("the Apps tab over HTTP", () => {
  it("shows the miniapps the backend lists, in a section the tab has", async () => {
    const products = [
      {slug: "mentra-captions", name: "实时字幕", summary: "字幕显示在眼镜上。", description: "长介绍",
       categories: ["精选", "无障碍"], installed: true,
       permission_details: [{name: "麦克风", description: "听你说话"}]},
      {slug: "mentra-recorder", name: "录音", summary: "录到手机上。", categories: ["办公"], installed: true},
    ]
    const fetcher = (async () => ({ok: true, status: 200, json: async () => ({products})})) as unknown as typeof fetch
    const api = new HttpPhoneApi("http://aios.test", undefined, fetcher)
    const apps = (await api.apps()).map((app) => ({
      id: app.slug,
      category: app.categories?.find((c) => ["办公", "生活", "社交", "学习", "系统"].includes(c))
        ?? app.categories?.find((c) => c !== "精选") ?? "生活",
    }))
    expect(apps).toEqual([{id: "mentra-captions", category: "无障碍"}, {id: "mentra-recorder", category: "办公"}])
  })
})

describe("data source switch", () => {
  it("flips between fake data and the real backend", () => {
    configureHubSource({kind: "http", baseUrl: "http://127.0.0.1:8000"})
    expect(hubSource().api).toBeInstanceOf(HttpPhoneApi)
    configureHubSource({kind: "fake"})
    expect(hubSource().api).toBeInstanceOf(FakePhoneApi)
  })
})

describe("登录 keeps you signed in", () => {
  const load = async () => {
    // Fresh module each time, so the in-memory half starts empty and only what
    // was written to the phone's store can bring the session back.
    const path = require.resolve("../data/account")
    delete require.cache[path]
    return (await import(`../data/account?t=${Math.random()}`)) as typeof import("../data/account")
  }
  it("a signed-in phone comes back signed in after a restart", async () => {
    const {configureHubSource} = await import("../data/source")
    configureHubSource({kind: "http", baseUrl: "http://aios.test"})
    const first = await load()
    const fetcher = async () =>
      ({ok: true, status: 200, json: async () => ({token: "tok_1", user: {user_id: "usr_a", phone: "+8613800138000"}})}) as Response
    const realFetch = globalThis.fetch
    globalThis.fetch = fetcher as unknown as typeof fetch
    try {
      const session = await first.signIn("13800138000", "123456")
      expect(session.userId).toBe("usr_a")
      const {cloudClientService} = await import("../local-service-bridge")
      expect(cloudClientService.getMentraUserId()).toBe("aios:usr_a")
      // Restart: a new copy of the module, nothing in memory.
      const next = await load()
      expect(next.currentSession()).toBeNull()
      expect(next.restoreSession()?.token).toBe("tok_1")
      // And signing out forgets it for good.
      await next.signOut()
      expect(cloudClientService.getMentraUserId()).not.toBe("aios:usr_a")
      const third = await load()
      expect(third.restoreSession()).toBeNull()
    } finally {
      globalThis.fetch = realFetch
      configureHubSource({kind: "fake"})
    }
  })
})
