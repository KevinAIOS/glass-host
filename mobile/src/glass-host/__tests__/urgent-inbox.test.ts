import {describe, expect, it} from "bun:test"
import type {ReactElement} from "react"
import type {Answer, InboxItem} from "../data/types"
import {AutomaticInboxPrompts, watchForegroundInbox} from "../screens/asks/automatic-inbox"
import {buildAnswer, openAsk, type Choice} from "../screens/asks/AskSheets"
import type {Hub, Overlay} from "../screens/context"

const base = {schema_version: "v1alpha" as const, experience: "custom-experience", experience_name: "正在帮你的助手",
  question: "要继续吗？", written_by: "system" as const, created_at: 1, state: "pending" as const, urgent: true}
const confirm = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({...base, item_id: id,
  kind: "confirm", confirm: {primary_label: "继续", secondary_label: "停下"}, ...extra}) as InboxItem
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function harness(item: InboxItem, alertValue = "yes") {
  const answers: Answer[] = []
  const alerts: Parameters<Overlay["alert"]>[0][] = []
  const presentations: ("bottom" | "center" | undefined)[] = []
  let sheet: ReactElement<{name: string; onAnswer(choice: Choice): Promise<boolean>}> | undefined
  let dismiss: (() => void) | undefined
  let homeCalls = 0
  const source = {
    api: {
      inbox: async () => [item],
      home: async () => { homeCalls += 1; return {happening: []} },
      answer: async (_id: string, answer: Answer) => { answers.push(answer); return {ok: true} },
    },
    extras: {experienceName: () => "旧名字"},
  }
  const overlay = {
    alert: async (spec: Parameters<Overlay["alert"]>[0]) => { alerts.push(spec); return alertValue },
    sheet: (render: Parameters<Overlay["sheet"]>[0], onDismiss?: () => void, presentation?: "bottom" | "center") => {
      presentations.push(presentation)
      dismiss = onDismiss
      const close = () => onDismiss?.()
      sheet = render(close) as typeof sheet
      return close
    },
  }
  let currentSource = source
  const hub = {source: () => currentSource, overlay} as unknown as Hub
  return {hub, answers, alerts, presentations, sheet: () => sheet!, dismiss: () => dismiss?.(), homeCalls: () => homeCalls,
    changeSource: () => { currentSource = {...source} }}
}

describe("urgent inbox presentation", () => {
  const cases: {item: InboxItem; choice: Choice; result: object}[] = [
    {item: confirm("ask_confirm"), choice: {confirmed: false}, result: {confirmed: false}},
    {item: {...base, item_id: "ask_choose", kind: "choose", choose: {options: [{id: "a", label: "A"}, {id: "b", label: "B"}]}}, choice: {chosen: ["b"]}, result: {chosen: ["b"]}},
    {item: {...base, item_id: "ask_text", kind: "text", text: {max_length: 20}}, choice: {text: "  明天  "}, result: {text: "明天"}},
    {item: {...base, item_id: "ask_action", kind: "action_approval", action_approval: {action_type: "pay", action_summary: "付款", risk_level: "high"}}, choice: {granted: true}, result: {granted: true, lasts: "this_time"}},
  ]
  for (const {item, choice, result} of cases) {
    it(`centers ${item.kind}, submitting only the user's existing Answer choice`, async () => {
      const h = harness(item)
      const opened = openAsk(h.hub, item.item_id)
      await flush()
      expect(h.presentations).toEqual(["center"])
      expect(h.sheet().props.name).toBe(item.experience_name!)
      expect(h.answers).toEqual([])
      await h.sheet().props.onAnswer(choice)
      expect(await opened).toBe(true)
      expect(h.answers).toEqual([expect.objectContaining({schema_version: "v1alpha", item_id: item.item_id,
        kind: item.kind, outcome: "answered", ...result})])
    })
  }

  it("keeps permission and data-share grants in their existing centered alert protocol", async () => {
    const items: InboxItem[] = [
      {...base, item_id: "ask_perm", kind: "permission", permission: {permission: "aios.permission.camera"}},
      {...base, item_id: "ask_share", kind: "data_share", data_share: {from_experience: "calendar", what: "今天的会议"}},
    ]
    for (const item of items) {
      const h = harness(item)
      expect(await openAsk(h.hub, item.item_id)).toBe(true)
      expect(h.alerts).toHaveLength(1)
      expect(h.presentations).toEqual([])
      expect(h.homeCalls()).toBe(0)
      expect(h.answers[0]).toMatchObject({kind: item.kind, granted: true, lasts: "until_uninstall"})
    }
  })

  it("offers this run in the urgent sensory permission alert and sends the selected lifetime", async () => {
    const item: InboxItem = {...base, item_id: "ask_once", kind: "permission", permission: {permission: "aios.permission.microphone"}}
    const h = harness(item, "once")
    expect(await openAsk(h.hub, item.item_id)).toBe(true)
    expect(h.alerts[0].actions).toContainEqual({label: "只在这次", role: "primary", value: "once"})
    expect(h.answers[0]).toMatchObject({kind: "permission", granted: true, lasts: "this_time"})
    expect(buildAnswer(item, {granted: false, lasts: "this_time"})).not.toHaveProperty("lasts")
  })

  it("does not change ordinary action/data-share or high-risk action lifetimes", () => {
    const ordinary: InboxItem = {...base, item_id: "ask_action", kind: "action_approval", action_approval: {action_type: "send", action_summary: "发送", risk_level: "low"}}
    const share: InboxItem = {...base, item_id: "ask_share", kind: "data_share", data_share: {from_experience: "calendar", what: "今天的会议"}}
    const high: InboxItem = {...ordinary, action_approval: {...ordinary.action_approval, risk_level: "high"}}
    expect(buildAnswer(ordinary, {granted: true})).toMatchObject({lasts: "until_uninstall"})
    expect(buildAnswer(share, {granted: true})).toMatchObject({lasts: "until_uninstall"})
    expect(() => buildAnswer(ordinary, {granted: true, lasts: "this_time"})).toThrow()
    expect(() => buildAnswer(share, {granted: true, lasts: "this_time"})).toThrow()
    expect(() => buildAnswer(high, {granted: true, lasts: "until_uninstall"})).toThrow()
  })

  it("leaves ordinary questions in a bottom sheet and dismissing never answers", async () => {
    const item = confirm("ask_later", {urgent: false})
    const h = harness(item)
    const opened = openAsk(h.hub, item.item_id)
    await flush()
    expect(h.presentations).toEqual(["bottom"])
    h.dismiss()
    expect(await opened).toBe(false)
    expect(h.answers).toEqual([])
  })

  it("dismissing an urgent dialog does not answer or grant anything", async () => {
    const item = confirm("ask_dismiss")
    const h = harness(item)
    const opened = openAsk(h.hub, item.item_id)
    await flush()
    h.dismiss()
    expect(await opened).toBe(false)
    expect(h.answers).toEqual([])
  })

  it("does not display a response returned for an earlier account or connection", async () => {
    const item = confirm("ask_previous_account")
    const h = harness(item)
    const opened = openAsk(h.hub, item.item_id)
    h.changeSource()
    expect(await opened).toBe(false)
    expect(h.presentations).toEqual([])
    expect(h.answers).toEqual([])
  })

  it("does not submit a displayed question with a different account or connection", async () => {
    const item = confirm("ask_switched_account")
    const h = harness(item)
    const opened = openAsk(h.hub, item.item_id)
    await flush()
    h.changeSource()
    expect(await h.sheet().props.onAnswer({confirmed: true})).toBe(false)
    expect(await opened).toBe(false)
    expect(h.answers).toEqual([])
  })

  it("cancels the old account's visible dialog without answering when its Hub scope ends", async () => {
    const item = confirm("ask_cancelled_scope"), h = harness(item), abort = new AbortController()
    const opened = openAsk(h.hub, item.item_id, {signal: abort.signal})
    await flush()
    abort.abort()
    expect(await opened).toBe(false)
    expect(await h.sheet().props.onAnswer({confirmed: true})).toBe(false)
    expect(h.answers).toEqual([])
  })
})

describe("automatic inbox prompts", () => {
  it("refreshes all-tab inbox in foreground every three seconds, immediately on return, and never overlaps requests", async () => {
    let calls = 0, interval = 0, stopped = 0
    let tick!: () => void, change!: (active: boolean) => void, release!: () => void
    const stop = watchForegroundInbox({active: () => true,
      onChange: fn => {change = fn; return () => {stopped++}},
      every: (fn, ms) => {tick = fn; interval = ms; return () => {stopped++}},
      reload: () => {calls++; return new Promise<void>(resolve => {release = resolve})},
    })
    expect(interval).toBe(3000)
    expect(calls).toBe(1)
    tick(); tick()
    expect(calls).toBe(1)
    release(); await flush()
    change(false); tick()
    expect(calls).toBe(1)
    change(true)
    expect(calls).toBe(2)
    release(); await flush()
    stop(); tick(); change(true)
    expect(calls).toBe(2)
    expect(stopped).toBe(2)
  })
  it("prioritizes urgent items, serializes prompts across refreshes and never repeats a dismissed item", () => {
    const queue = new AutomaticInboxPrompts()
    const permission: InboxItem = {...base, urgent: false, item_id: "ask_permission", kind: "permission", permission: {permission: "aios.permission.camera"}}
    const a = confirm("ask_a"), b = confirm("ask_b")
    const items = [permission, a, b]
    const running = new Set([base.experience])
    expect(queue.take(items, running)?.item_id).toBe(a.item_id)
    expect(queue.take(items, running)).toBeUndefined()
    queue.finished("unrelated")
    expect(queue.take(items, running)).toBeUndefined()
    queue.finished(a.item_id)
    expect(queue.take(items, running)?.item_id).toBe(b.item_id)
    queue.finished(b.item_id)
    expect(queue.take(items, running)?.item_id).toBe(permission.item_id)
    queue.finished(permission.item_id)
    expect(queue.take(items, running)).toBeUndefined()
  })

  it("does not auto-open ordinary, expired, answered, dismissed, or withdrawn questions", () => {
    const items = [confirm("ordinary", {urgent: false}), confirm("expired", {expires_at: 10}),
      ...(["answered", "dismissed", "expired", "withdrawn"] as const).map((state) => confirm(state, {state}))]
    expect(new AutomaticInboxPrompts().take(items, new Set(), 10)).toBeUndefined()
  })

  it("uses the system urgency even when the separate home snapshot does not list the Experience", () => {
    const item = confirm("ask_running_elsewhere")
    expect(new AutomaticInboxPrompts().take([item], new Set())).toBe(item)
    expect(new AutomaticInboxPrompts().take([confirm("ask_not_urgent", {urgent: false})], new Set([base.experience]))).toBeUndefined()
  })
})
