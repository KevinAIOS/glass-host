/** The pure helpers behind the screens: copy, grouping and the answers we post. */
jest.mock("react-native-share", () => ({__esModule: true, default: {open: jest.fn()}}))
// Jest supplies the native host dependencies; these assertions execute the real screen helpers.
import {FakePhoneApi} from "../data/fake"
import {groupApps, searchApps} from "../screens/apps/Apps"
import {itemMeta, storyHero, storySections} from "../screens/market/Story"
import {buildAnswer, dataShareTitle, splitPermissionDetail} from "../screens/asks/AskSheets"
import {assetMeta, assetTitle, groupByDay, rollCardLine} from "../screens/assets/Assets"
import {metricLine, parseDetail, sortListItems, timelinePresentation} from "../screens/assets/Reader"
import {deniedTitle, waitingPermission} from "../screens/experiences/ExperiencePage"
import {noneOnNote, stoppedNote} from "../screens/experiences/MyExperiences"
import {isGranted, lastUseNote, permissionStatus} from "../screens/experiences/Permissions"
import {cardMeta} from "../screens/market/Market"
import {splitBio} from "../screens/market/Developer"
import {disconnectMessage, forgetMessage} from "../screens/settings/DevicePage"
import {allowLabel, heldOutcome, heldReason, ruleTitle, withRuleEnabled} from "../screens/settings/Interrupt"
import {isLatin} from "../components/primitives"
import {archivo, archivoFamily} from "../theme"
import * as seed from "../data/seed"
import type {InboxItem, UserSettings} from "../data/types"

const NOW = new Date(2026, 8, 21, 15, 20).getTime()
const HOUR = 3600_000

describe("需要你: the answer we post", () => {
  const item = (raw: unknown) => raw as InboxItem
  it("confirm keeps which button was tapped", () => {
    expect(buildAnswer(item(seed.inbox[0].item), {confirmed: true}, NOW)).toEqual({
      schema_version: "v1alpha",
      item_id: "ask_dec001",
      kind: "confirm",
      outcome: "answered",
      at: NOW,
      confirmed: true,
    })
  })
  it("choose only accepts options that were offered, single unless multiple", () => {
    const choose = item(seed.inbox[1].item)
    expect(buildAnswer(choose, {chosen: ["travel"]}, NOW)).toMatchObject({chosen: ["travel"]})
    expect(() => buildAnswer(choose, {chosen: ["nope"]}, NOW)).toThrow()
    expect(() => buildAnswer(choose, {chosen: ["travel", "work"]}, NOW)).toThrow()
  })
  it("text trims, caps at max_length and refuses empty", () => {
    const text = item(seed.inbox[3].item)
    expect(buildAnswer(text, {text: "  杭州的雨  "}, NOW)).toMatchObject({text: "杭州的雨"})
    expect(() => buildAnswer(text, {text: "   "}, NOW)).toThrow()
  })
  it("a granted permission lasts until uninstall; a high-risk action only this time", () => {
    expect(buildAnswer(item(seed.inbox[2].item), {granted: true}, NOW)).toMatchObject({granted: true, lasts: "until_uninstall"})
    expect(buildAnswer(item(seed.inbox[2].item), {granted: false}, NOW)).toEqual({
      schema_version: "v1alpha",
      item_id: "ask_prm001",
      kind: "permission",
      outcome: "answered",
      at: NOW,
      granted: false,
    })
    const payment = item({...(seed.inbox[5].item as object), kind: "action_approval", action_approval: {action_type: "jd.order.pay", action_summary: "付款", risk_level: "high"}})
    expect(buildAnswer(payment, {granted: true}, NOW)).toMatchObject({lasts: "this_time"})
  })
  it("the answer the fake backend gets back is accepted", async () => {
    const api = new FakePhoneApi({now: () => NOW})
    const answer = buildAnswer(item(seed.inbox[0].item), {confirmed: true}, NOW)
    expect(await api.answer(answer.item_id, answer)).toEqual({ok: true})
  })
  it("splits the permission detail into reason and the grey notes", () => {
    const {reason, notes} = splitPermissionDetail("用来在你想不起对方是谁的时候，悄悄提醒你。只在它工作的时候听，不录音。")
    expect(reason).toBe("用来在你想不起对方是谁的时候，悄悄提醒你。")
    expect(notes[0]).toBe("只在它工作的时候听，不录音。")
    expect(notes.at(-1)).toContain("收回")
  })
  it("breaks the data-share title where the design breaks it", () => {
    expect(dataShareTitle("「附近吃的」想知道你今天有没有会")).toBe("「附近吃的」想知道\n你今天有没有会")
  })
})

describe("我的 Experience", () => {
  it("says what stopped after a swap or a turn-off", () => {
    expect(stoppedNote("会议理解")).toBe("会议理解已经停下，记下的留在 Assets 里。")
    expect(noneOnNote("会议理解", 3)).toBe("三个都没开。会议理解已经停下，记下的留在 Assets 里。")
  })
})

describe("Experience 页", () => {
  it("shows the denied-permission notice only while it is waiting for it", async () => {
    const api = new FakePhoneApi({now: () => NOW})
    await api.install("prd_cook01")
    await api.setPermission("home-cook", "aios.permission.camera", "not_allowed")
    const detail = await api.experience("home-cook")
    expect(waitingPermission(detail, "permission")?.permission).toBe("aios.permission.camera")
    expect(waitingPermission(await api.experience("meeting-notes"), undefined)).toBeUndefined()
    expect(deniedTitle({name: "眼镜摄像头", purpose: "看你在做什么"})).toContain("摄像头")
  })
  it("names permission states in the design's words", () => {
    expect(permissionStatus.while_running).toBe("仅在它工作时")
    expect(permissionStatus.never_requested).toBe("没请求过")
    expect(isGranted({state: "while_running"})).toBe(true)
    expect(isGranted({state: "not_allowed"})).toBe(false)
    expect(
      lastUseNote(
        [{use_id: "u1", permission: "aios.permission.microphone", activity_id: "a", at: NOW - 58 * 60_000}],
        [{permission: "aios.permission.microphone", name: "麦克风", purpose: "", state: "while_running"}],
        NOW,
      ),
    ).toContain("14:22")
  })
})

describe("Market", () => {
  it("writes a card's second line as 类型 · 一句话", () => {
    expect(cardMeta({mode: "guardian", summary: "看到外语，译文自己出现"})).toBe("守候 · 看到外语，译文自己出现")
  })
  it("splits a developer bio into the tagline and the introduction", () => {
    expect(splitBio(seed.developers[0].bio)).toEqual({
      tagline: "官方 · 眼镜和这个 App 都是我们做的",
      intro: "官方出的几个 Experience，平时最常用的都在这里。",
    })
  })
})

describe("Assets", () => {
  const item = (id: string, at: number, extra: object = {}) =>
    ({output_id: id, format: "report" as const, title: "设计评审纪要", experience: {slug: "meeting-notes", name: "会议理解"}, created_at: at, ...extra})
  it("groups by 今天 / 昨天 / date", () => {
    const groups = groupByDay([item("a", NOW), item("b", NOW - 26 * HOUR), item("c", NOW - 5 * 24 * HOUR)], NOW)
    expect(groups.map((g) => g.day)).toEqual(["今天", "昨天", "9 月 16 日"])
  })
  it("puts the count in the title and the format, Experience and time underneath", () => {
    expect(assetTitle({title: "待办", summary: "5 条", format: "list"})).toBe("待办 · 5 条")
    expect(assetTitle({title: "设计评审纪要", summary: "刚刚", format: "report"})).toBe("设计评审纪要")
    expect(assetMeta(item("a", NOW), "clock", NOW)).toBe("Report · 会议理解 · 15:20")
  })
})

describe("Reader", () => {
  it("shows newest Timeline dates and entries first without changing source records or cites", () => {
    const items = [
      {at: new Date(2026, 9, 15, 18, 0).getTime(), title: "昨天晚饭", cites: ["entry-yesterday"]},
      {at: new Date(2026, 9, 16, 8, 0).getTime(), title: "今天早饭", cites: ["entry-breakfast"]},
      {at: new Date(2026, 9, 15, 9, 0).getTime(), title: "昨天早饭", cites: ["entry-oldest"]},
      {at: new Date(2026, 9, 16, 12, 0).getTime(), title: "今天午饭", cites: ["entry-newest"]},
    ]
    const before = JSON.stringify(items)
    items.forEach(item => {Object.freeze(item.cites); Object.freeze(item)})
    Object.freeze(items)
    const {rows, span} = timelinePresentation(items)
    expect(rows.map(row => row.index)).toEqual([3, 1, 0, 2])
    expect(rows.map(row => row.day ?? null)).toEqual(["2026年10月16日", null, "2026年10月15日", null])
    expect(rows.map(row => row.item.title)).toEqual(["今天午饭", "今天早饭", "昨天晚饭", "昨天早饭"])
    for (const row of rows) {
      expect(row.item).toBe(items[row.index])
      expect(row.item.cites).toBe(items[row.index].cites)
    }
    expect(JSON.stringify(items)).toBe(before)
    expect(span).toBe("2026年10月15日 09:00–2026年10月16日 12:00")
  })
  it("keeps the source order for equal Timeline timestamps", () => {
    const at = new Date(2026, 9, 16, 12, 0).getTime()
    const {rows, span} = timelinePresentation([{at, title: "同一刻第一条"}, {at, title: "同一刻第二条"}])
    expect(rows.map(row => row.index)).toEqual([0, 1])
    expect(rows.map(row => row.item.title)).toEqual(["同一刻第一条", "同一刻第二条"])
    expect(rows.map(row => row.day ?? null)).toEqual(["2026年10月16日", null])
    expect(span).toBe("12:00–12:00")
  })
  it("keeps Timeline summary spans earliest to latest for empty, one-day and year-crossing records", () => {
    expect(timelinePresentation([])).toEqual({rows: [], span: ""})
    const sameDay = timelinePresentation([
      {at: new Date(2026, 9, 16, 12, 0).getTime()},
      {at: new Date(2026, 9, 16, 8, 0).getTime()},
      {at: new Date(2026, 9, 16, 10, 0).getTime()},
    ])
    expect(sameDay.span).toBe("08:00–12:00")
    const acrossYear = timelinePresentation([
      {at: new Date(2027, 0, 1, 0, 1).getTime()},
      {at: new Date(2026, 11, 31, 23, 59).getTime()},
    ])
    expect(acrossYear.rows.map(row => row.day)).toEqual(["2027年1月1日", "2026年12月31日"])
    expect(acrossYear.span).toBe("2026年12月31日 23:59–2027年1月1日 00:01")
  })
  it("sinks done items to the bottom, keeping each half in order", () => {
    const items = [{text: "a"}, {text: "b", done: true}, {text: "c"}]
    expect(sortListItems(items).map((r) => r.item.text)).toEqual(["a", "c", "b"])
    expect(sortListItems(items, {0: true}).map((r) => r.item.text)).toEqual(["c", "a", "b"])
  })
  it("reads 它做了什么：… detail lines", () => {
    expect(parseDetail("它做了什么：读了你的日历\n它没有留下：脸和名字")).toEqual([
      {key: "它做了什么", value: "读了你的日历"},
      {key: "它没有留下", value: "脸和名字"},
    ])
    expect(parseDetail()).toEqual([])
  })
  it("writes metric lines the way the design does", () => {
    expect(metricLine({label: "每天平均", value: 5.4, unit: "小时"})).toBe("每天平均 5.4 小时")
    expect(metricLine({label: "最长一次连续", value: 190, unit: "分钟"})).toBe("最长一次连续 3 小时 10 分")
    expect(metricLine({label: "没戴的天数", value: 2, unit: "天"})).toBe("有 2 天没戴")
  })
})

describe("Apps", () => {
  it("keeps 最近用过 out of its category and hides 新来的 when only 系统 is left", () => {
    const {recent, sections, fresh, empty} = groupApps(seed.apps.map((a) => ({...a})))
    expect(recent.map((a) => a.id)).toEqual(["nearby-food", "taxi", "video", "takeout"])
    expect(sections.find((s) => s.category === "生活")?.apps.some((a) => a.id === "takeout")).toBe(false)
    expect(fresh.length).toBeGreaterThan(0)
    expect(empty).toBe(false)
    const onlySystem = groupApps(seed.apps.map((a) => ({...a, installed: a.category === "系统"})))
    expect(onlySystem.empty).toBe(true)
    expect(onlySystem.fresh).toEqual([])
  })
  it("searches installed and not-yet-used separately, by name, summary and what it is for", () => {
    const {mine, other} = searchApps(seed.apps.map((a) => ({...a})), "吃")
    expect(mine.map((a) => a.id)).toContain("nearby-food")
    expect(other.map((a) => a.id)).toContain("booking")
    expect(searchApps(seed.apps, "  ")).toEqual({mine: [], other: []})
  })
})

describe("设备页和打断规则", () => {
  it("says what a disconnect stops", async () => {
    const home = await new FakePhoneApi({now: () => NOW}).home()
    const message = disconnectMessage(home)
    expect(message).toContain("会议理解正在用它记录")
    expect(message).toContain(`守候的 ${home.guarding.length} 个会停下`)
    expect(disconnectMessage(undefined)).toContain("等眼镜重新连上")
  })
  it("warns about photos that are still on the glasses", () => {
    expect(forgetMessage({id: "g1", name: "G1", phase: "connected", capabilities: [], unimported: 24})).toContain("24 项没导入")
    expect(forgetMessage({id: "g1", name: "G1", phase: "connected", capabilities: []})).toBe("以后想用，要重新配对。")
  })
  it("titles a time rule with its range and keeps the other rules' wording", () => {
    const settings = seed.interrupt as UserSettings
    expect(settings.rules.map(ruleTitle)).toEqual(["开会的时候", "开车的时候", "夜里 22:00 – 7:00"])
    expect(settings.rules.map((r) => allowLabel[r.allow])).toEqual(["不出声，只在眼镜上显示", "什么都不打断", "只有你标成紧急的"])
    const off = withRuleEnabled(settings, "rul_night", false)
    expect(off.rules.find((r) => r.rule_id === "rul_night")?.enabled).toBe(false)
    expect(off.rules.find((r) => r.rule_id === "rul_meeting")?.enabled).toBe(true)
    expect(settings.rules.find((r) => r.rule_id === "rul_night")?.enabled).toBe(true)
  })
})

describe("AIOS 拍的照片 card", () => {
  it("says what is on the phone, or that nothing was taken yet", () => {
    expect(rollCardLine("loading", [])).toBe("正在读取…")
    expect(rollCardLine("ready", [])).toBe("还没有 AIOS 拍的照片")
    const item = {id: "a", kind: "photo" as const, uri: "file:///a.jpg", mimeType: "image/jpeg" as const, bytes: 1, takenAt: 1, width: 1, height: 1}
    expect(rollCardLine("ready", [item, {...item, id: "b", kind: "video", mimeType: "video/mp4"}])).toBe("1 张照片 · 1 段视频")
  })
})

describe("刚才没打扰你的", () => {
  it("says what happened and why, and muting adds the Experience to the block list", async () => {
    const api = new FakePhoneApi({now: () => NOW})
    const held = await api.held()
    expect(held.length).toBeGreaterThan(0)
    expect(heldOutcome(held[0])).toBe(held[0].outcome === "display_only" ? "只在眼镜上显示了" : "没有打扰你")
    expect(heldReason[held[0].reason]).toBe("按你的规则")
    const target = held.find((h) => h.experience === "live-translate")!
    expect(await api.feedback({schema_version: "v1alpha", output_ref: target.output_ref, action: "mute_1h", at: NOW})).toEqual({ok: true})
    const settings = await api.interruptSettings()
    const blocked = settings.block_list.find((b) => b.experience === "live-translate")
    expect(blocked?.until).toBe(NOW + 3600_000)
  })
})

describe("字体", () => {
  it("only lets Archivo near text without Chinese (Android has no fallback in a family)", () => {
    expect(isLatin("Experiences")).toBe(true)
    expect(isLatin("82%")).toBe(true)
    expect(isLatin("13:40–15:05")).toBe(true)
    expect(isLatin("已连接 · 82%")).toBe(false)
    expect(isLatin("待办 · 5 条")).toBe(false)
  })
  it("names one file per weight", () => {
    expect(archivo(600)).toEqual({fontFamily: "Archivo-SemiBold"})
    expect(Object.values(archivoFamily)).toEqual(["Archivo-Regular", "Archivo-Medium", "Archivo-SemiBold"])
  })
})

describe("Market 专题: reading the page out of the contract's block list", () => {
  const card = (slug: string) => ({slug, name: slug, product_id: `prd_${slug}`, summary: "", mode: "realtime",
    developer: {developer_id: "dev_x", name: "X"}, installed: false, device_fit: "ok"}) as never
  it("everything before the first heading is the opener; each heading starts a section", () => {
    const {opener, sections} = storySections([
      {type: "paragraph", text: "引子"},
      {type: "heading", text: "替你看着火"},
      {type: "paragraph", text: "说明"},
      {type: "experience", card: card("home-cook")},
      {type: "experience", card: card("fire-watch")},
      {type: "heading", text: "下次还想做"},
      {type: "experience", card: card("home-dishes")},
    ] as never)
    expect(opener).toBe("引子")
    expect(sections.map((s) => [s.title, s.note, s.items.map((c) => (c.kind === "experience" ? c.card.slug : c.app.id))])).toEqual([
      ["替你看着火", "说明", ["home-cook", "fire-watch"]],
      ["下次还想做", "", ["home-dishes"]],
    ])
  })
  it("an App block (the backend's 打开 row) sits in the same section as the Experiences around it", () => {
    const {sections} = storySections([
      {type: "heading", text: "说话的时候"},
      {type: "app", app: {id: "aios-captions", name: "字幕", summary: "别人说的话变成字幕", package_name: "local.aios.captions"}, note: "实时字幕"},
      {type: "experience", card: card("home-cook")},
    ] as never)
    expect(sections[0].items.map((i) => i.kind)).toEqual(["app", "experience"])
    const first = sections[0].items[0]
    expect(first.kind === "app" && first.app.package_name).toBe("local.aios.captions")
    expect(itemMeta(first, "x")).toBe("实时字幕")
    expect(storyHero(sections[0].items.map((i) => (i.kind === "app" ? {type: "app", app: i.app} : {type: "experience", card: i.card})) as never)?.slug).toBe("home-cook")
  })
  it("an Experience before any heading still gets a section of its own", () => {
    const {opener, sections} = storySections([{type: "experience", card: card("home-cook")}] as never)
    expect(opener).toBe("")
    expect(sections).toEqual([{title: "", note: "", items: [expect.objectContaining({kind: "experience", card: expect.objectContaining({slug: "home-cook"})})]}])
  })
  it("two paragraphs under one heading stay together", () => {
    const {sections} = storySections([
      {type: "heading", text: "标题"},
      {type: "paragraph", text: "一"},
      {type: "paragraph", text: "二"},
    ] as never)
    expect(sections[0].note).toBe("一\n二")
  })
  it("the cover art follows the first Experience the story names", () => {
    expect(storyHero([{type: "paragraph", text: "x"}, {type: "experience", card: card("fire-watch")}] as never)?.slug).toBe("fire-watch")
    expect(storyHero([{type: "paragraph", text: "x"}] as never)).toBeUndefined()
  })
})
