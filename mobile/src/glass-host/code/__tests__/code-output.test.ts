import {describe, expect, it} from "bun:test"
import {CodeOutbox, type OutboxItem} from "../code-outbox"
import type {CodeEvent} from "../types"
import {exampleConfig, FakeClock, FakeHub, MemoryKv, OWNER, SLUG} from "./fake-hub"
import {harness} from "./harness"

const base = `/api/v1/phone/perception/experiences/${SLUG}/code`
const noop = {onUnmount() {}, onSignal() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})}}

describe("output.speak / output.notify through the Hub gate", () => {
  it("speaks only when the gate says played, then sends the played receipt", async () => {
    const decisions: unknown[] = []
    const h = harness({...noop, onMount: async (_ev, s) => {decisions.push(await s.output.speak("一号锅到时间了", {urgency: "high", dedupe_key: "pot-1"}))}})
    h.mount()
    await h.clock.advance(10)
    expect(h.hub.of(`${base}/outputs`, "POST")[0].body).toEqual({mount_id: "mount_1", kind: "speak", text: "一号锅到时间了", urgency: "high", dedupe_key: "pot-1"})
    expect(decisions).toEqual([{output_ref: "utt_1", outcome: "played", delivery: "phone_local"}])
    expect(h.spoken).toEqual(["一号锅到时间了"])
    expect(h.hub.receipts).toEqual([{ref: "utt_1", body: {mount_id: "mount_1", state: "played", ended_at_ms: expect.any(Number)}}])
  })
  it("does not play a suppressed output (it is held on the Hub)", async () => {
    const h = harness({...noop, onMount: async (_ev, s) => {await s.output.speak("别打扰")}})
    h.hub.decision = {outcome: "suppressed", delivery: "held", reason: "muted"}
    h.mount()
    await h.clock.advance(10)
    expect(h.spoken).toEqual([])
    expect(h.hub.receipts).toEqual([])
  })
  it("falls back to a phone notification when the gate says so", async () => {
    const h = harness({...noop, onMount: async (_ev, s) => {await s.output.speak("锅开了")}})
    h.hub.decision = {outcome: "display_only", fallback: "phone_notification", delivery: "phone_local"}
    h.mount()
    await h.clock.advance(10)
    expect(h.spoken).toEqual([])
    expect(h.notified).toEqual([{slug: SLUG, text: "锅开了"}])
    expect(h.hub.receipts[0]).toMatchObject({body: {state: "posted"}})
  })
  it("notify posts a local notification and a posted receipt", async () => {
    const h = harness({...noop, onMount: async (_ev, s) => {await s.output.notify("两锅都好了", {title: "多锅计时", open: "/pots"})}})
    h.mount()
    await h.clock.advance(10)
    expect(h.notified).toEqual([{slug: SLUG, text: "两锅都好了", title: "多锅计时", open: "/pots"}])
    expect(h.hub.receipts[0]).toMatchObject({ref: "utt_1", body: {state: "posted"}})
  })
  it("an onUtterance reply is spoken as a solicited output with its answer window", async () => {
    const h = harness({...noop, onMount() {}, onUtterance: () => ({reply: "好的，五分钟后提醒你", await_answer_ms: 15000})},
      {...exampleConfig(), phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["mount", "unmount", "signal", "button", "timer", "tool", "utterance"]}})
    h.mount()
    h.host.realityEvent(OWNER, {sequence: 3, experience: SLUG, type: "utterance", run_id: null, utterance: {text: "五分钟后提醒我", rule: 2, reply_window_ms: 8000, started_at_ms: 1, ended_at_ms: 2}}, "e")
    await h.clock.advance(10)
    expect(h.hub.of(`${base}/outputs`, "POST")[0].body).toEqual({mount_id: "mount_1", kind: "speak", text: "好的，五分钟后提醒你", await_answer_ms: 15000, solicited: true})
    expect(h.spoken).toEqual(["好的，五分钟后提醒你"])
  })
  it("a server speak pushed as a code event is played and acknowledged without the App", async () => {
    const h = harness({...noop, onMount() {}})
    const pushed: CodeEvent = {event_id: "cev_out", type: "output", seq: 9, at_ms: 1, runtime: "server", installation: "1.1.0", data: {output_ref: "utt_9", kind: "speak", text: "合同发了吗？", await_answer_ms: 15000}}
    h.host.hubCodeEvent(SLUG, pushed)
    h.host.hubCodeEvent(SLUG, pushed)
    await h.clock.advance(10)
    expect(h.spoken).toEqual(["合同发了吗？"])
    expect(h.app.launches).toBe(0)
    expect(h.hub.receipts).toEqual([{ref: "utt_9", body: {state: "played", ended_at_ms: expect.any(Number)}}])
  })
})

describe("CodeOutbox (no glasses, no mount)", () => {
  function outbox(waitEnabled = true) {
    const clock = new FakeClock(), hub = new FakeHub(clock), kv = new MemoryKv()
    const shown: OutboxItem[] = []
    const box = new CodeOutbox({request: hub.request, clock, kv, notify: async item => {shown.push(item); return "posted"}, waitEnabled: () => waitEnabled, enabled: () => true, report: () => {}})
    return {clock, hub, kv, box, shown}
  }
  const item = (id: string, cursor: number) => ({cursor, item_id: id, slug: "promise-reminders", output_ref: `utt_${id}`, kind: "notify", title: "承诺提醒", text: `提醒 ${id}`, urgency: "normal", created_at_ms: 1})
  it("shows each item once, acknowledges it, and keeps its cursor", async () => {
    const o = outbox()
    o.hub.outbox.push(item("a", 1), item("b", 2))
    expect(await o.box.pollOnce()).toBe(0)
    expect(o.shown.map(i => i.item_id)).toEqual(["a", "b"])
    expect(o.hub.outboxReceipts).toEqual([{item: "a", state: "posted"}, {item: "b", state: "posted"}])
    expect(o.hub.calls[0].path).toBe("/api/v1/phone/code/outbox?after=0&wait_ms=8000")
    o.hub.outbox.push(item("b", 2))
    await o.box.pollOnce()
    expect(o.hub.calls.at(-1)!.path).toBe("/api/v1/phone/code/outbox?after=2&wait_ms=8000")
    expect(o.shown).toHaveLength(2)
  })
  it("starts over from cursor 0 when the Hub epoch changes", async () => {
    const o = outbox(false)
    o.kv.set("aios.code.outbox.v1", {epoch: "boot-0", cursor: 40, seen: []})
    await o.box.pollOnce()
    expect(o.kv.get<{cursor: number; epoch: string}>("aios.code.outbox.v1")).toMatchObject({epoch: "boot-1", cursor: 0})
    o.hub.outbox.push(item("c", 1))
    await o.box.pollOnce()
    expect(o.shown.map(i => i.item_id)).toEqual(["c"])
  })
  it("still shows the items of the reply that reveals a new epoch (the Hub handed them out already)", async () => {
    const o = outbox(false)
    o.kv.set("aios.code.outbox.v1", {epoch: "boot-0", cursor: 0, seen: []})
    o.hub.outbox.push(item("d", 1))
    await o.box.pollOnce()
    expect(o.shown.map(i => i.item_id)).toEqual(["d"])
    expect(o.hub.outboxReceipts).toEqual([{item: "d", state: "posted"}])
    expect(o.kv.get<{cursor: number; epoch: string}>("aios.code.outbox.v1")).toMatchObject({epoch: "boot-1", cursor: 0})
  })
})
