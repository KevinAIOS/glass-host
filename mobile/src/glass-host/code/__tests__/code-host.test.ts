import {describe, expect, it} from "bun:test"
import {CodeRuntimeHost} from "../code-host"
import type {CodeEvent} from "../types"
import {exampleConfig, OWNER, settle, SLUG} from "./fake-hub"
import {harness} from "./harness"

const hubEvent = (id: string, type: CodeEvent["type"], data: unknown, seq = 1): CodeEvent => ({event_id: id, type, seq, at_ms: 1, runtime: "phone", installation: "0.6.0", data: data as never})
const signal = (sequence: number) => ({sequence, experience: SLUG, type: "wake", run_id: "run_1", event: {schema_version: "v1alpha", event_id: `ev${sequence}`, subscription_id: "pot-boiling", kind: "signal", occurred_at: 1, delivered_at: 2}})

describe("CodeRuntimeHost: lifecycle and ordering", () => {
  it("delivers pending lifecycle before onMount and acknowledges it", async () => {
    const order: string[] = []
    const h = harness({onInstall: ev => {order.push(`install:${ev.data.to_version}`)}, onMount: ev => {order.push(`mount:${ev.data.reason}:${ev.data.mount_id}`)}, onTimer() {}, onSignal() {}, onUnmount() {}, onButton() {}, tools: {start_pot_step: () => ({})}},
      exampleConfig({phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["install", "mount", "unmount", "signal", "button", "timer", "tool"]}}))
    h.mount({pending_lifecycle: ["install"]})
    await h.clock.advance(10)
    expect(order).toEqual(["install:0.6.0", "mount:enabled:mount_1"])
    expect(h.hub.acks).toEqual([{mount_id: "mount_1", phase: "install", to_version: "0.6.0"}])
    expect(h.app.launches).toBe(1)
  })
  it("runs handlers one at a time; a tool call jumps queued events but never interrupts the running one", async () => {
    const order: string[] = []
    let release!: () => void
    const h = harness({
      onMount: () => new Promise<void>(resolve => {order.push("mount:start"); release = () => {order.push("mount:end"); resolve()}}),
      onSignal: ev => {order.push(`signal:${ev.seq}`)}, onTimer() {}, onUnmount() {}, onButton() {},
      tools: {start_pot_step: args => {order.push(`tool:${(args as {pot_id: string}).pot_id}`); return {due_at_ms: 5}}},
    })
    h.mount()
    await h.clock.advance(10)
    h.host.realityEvent(OWNER, signal(1), "boot-1")
    h.host.hubCodeEvent(SLUG, hubEvent("cev_tool", "tool", {call_id: "call_1", tool: "start_pot_step", args: {pot_id: "p1"}, activity_id: "a", session_id: "s", deadline_ms: h.clock.t + 3000}, 2))
    await h.clock.advance(100)
    expect(order).toEqual(["mount:start"])
    release()
    await h.clock.advance(10)
    expect(order).toEqual(["mount:start", "mount:end", "tool:p1", "signal:1"])
    expect(h.hub.toolResults).toEqual([{mount_id: "mount_1", call_id: "call_1", ok: true, result: {due_at_ms: 5}}])
  })
})

describe("CodeRuntimeHost: unmount", () => {
  it("onUnmount runs while the mount is still valid; afterwards calls get MOUNT_EXPIRED and local timers are gone", async () => {
    const seen: unknown[] = []
    let session: import("../../../../modules/miniapp/src/experience").Session | undefined
    const h = harness({onMount: async (_ev, s) => {session = s; await s.timers.schedule({id: "t", in_ms: 60_000})}, onSignal() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})},
      onUnmount: async (ev, s) => {seen.push(ev.data); seen.push(await s.store.get("pot/1"))}})
    h.mount()
    await h.clock.advance(10)
    expect(h.host.timers.armedIds(OWNER)).toEqual(["t"])
    const done = h.host.unmounted(OWNER, "disabled")
    await h.clock.advance(10)
    await done
    expect(seen).toEqual([{reason: "disabled", mount_id: "mount_1"}, {value: null, rev: 0}])
    expect(h.host.timers.armedIds(OWNER)).toEqual([])
    await expect(session!.store.get("x")).rejects.toMatchObject({code: "MOUNT_EXPIRED"})
  })
  it("a deliberate stop of the context is not counted as a crash", async () => {
    const h = harness({onMount: () => new Promise<void>(() => {}), onUnmount() {}, onSignal() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    await h.clock.advance(10)
    h.host.stopping(OWNER)
    await h.app.restart(OWNER)
    await h.clock.advance(10)
    expect(h.host.slot(OWNER)!.crashes).toEqual([])
  })
})

describe("CodeRuntimeHost: at most once", () => {
  it("persists the cursor before the handler, drops repeats, and starts over when the Hub epoch changes", async () => {
    const seen: number[] = []
    let kvAtHandler: unknown
    const h = harness({onSignal: ev => {seen.push(ev.seq); kvAtHandler = h.kv.get(`aios.code.cursor.v1:${SLUG}`)}, onMount() {}, onUnmount() {}, onTimer() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    h.host.realityEvent(OWNER, signal(7), "boot-1")
    expect(h.kv.get<unknown>(`aios.code.cursor.v1:${SLUG}`)).toEqual({epoch: "boot-1", seq: 7})
    h.host.realityEvent(OWNER, signal(7), "boot-1")
    h.host.realityEvent(OWNER, signal(5), "boot-1")
    await h.clock.advance(10)
    expect(seen).toEqual([7])
    expect(kvAtHandler).toEqual({epoch: "boot-1", seq: 7})
    h.host.epochChanged()
    h.host.realityEvent(OWNER, signal(1), "boot-2")
    await h.clock.advance(10)
    expect(seen).toEqual([7, 1])
  })
  it("never runs the same Hub event_id twice, even after a restart of the Host", async () => {
    const seen: string[] = []
    const h = harness({onTimer: ev => {seen.push(ev.event_id)}, onMount() {}, onUnmount() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    const ev = hubEvent("cev_A", "timer", {timer_id: "t", payload: null, due_at_ms: 1, fired_at_ms: 1, late_ms: 0, fired_by: "server"})
    h.host.hubCodeEvent(SLUG, ev)
    h.host.hubCodeEvent(SLUG, ev)
    await h.clock.advance(10)
    const again = new CodeRuntimeHost({request: h.hub.request, kv: h.kv, clock: h.clock, app: h.app, local: {speak: async () => "played", notify: async () => "posted"}, unmount: async () => {}, report: () => {}})
    again.register(OWNER, SLUG, exampleConfig())
    again.hubCodeEvent(SLUG, ev)
    await h.clock.advance(10)
    expect(seen).toEqual(["cev_A"])
  })
})

describe("CodeRuntimeHost: session APIs against the fake Hub", () => {
  it("store CAS conflicts come back as values; timers fire through POST .../fire", async () => {
    const results: unknown[] = []
    const fired: unknown[] = []
    const h = harness({
      onMount: async (_ev, s) => {
        results.push(await s.store.cas("pot/1", 0, {step: 1}))
        results.push(await s.store.cas("pot/1", 0, {step: 9}))
        results.push(await s.timers.schedule({id: "pot-1/step-2", in_ms: 60_000, payload: {pot: 1}, fallback: "notify", fallback_text: "一号锅到时间了"}))
      },
      onTimer: ev => {fired.push(ev.data)}, onUnmount() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})},
    })
    h.mount()
    await h.clock.advance(10)
    expect(results[0]).toEqual({ok: true, rev: 1})
    expect(results[1]).toEqual({ok: false, code: "STORE_CONFLICT", current: {value: {step: 1}, rev: 1}})
    expect(results[2]).toMatchObject({timer_id: "pot-1/step-2", owner_runtime: "phone", state: "scheduled"})
    expect(h.host.timers.armedIds(OWNER)).toEqual(["pot-1/step-2"])
    await h.clock.advance(60_000)
    expect(fired).toEqual([expect.objectContaining({timer_id: "pot-1/step-2", payload: {pot: 1}, fired_by: "phone"})])
    expect(h.hub.of(`/api/v1/phone/perception/experiences/${SLUG}/code/timers/pot-1%2Fstep-2/fire`, "POST")).toHaveLength(1)
  })
  it("does not deliver onTimer when fire answers 409 (the Hub fallback or a cancel won)", async () => {
    const fired: unknown[] = []
    const h = harness({onTimer: ev => {fired.push(ev)}, onMount() {}, onUnmount() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.hub.timers.set("t1", {timer_id: "t1", owner_runtime: "phone", state: "scheduled", due_at_ms: h.clock.t + 1000, remaining_ms: null, payload: null, fallback: "notify", created_at_ms: 0})
    h.mount()
    await h.clock.advance(10)
    h.hub.timers.get("t1")!.state = "fired"
    await h.clock.advance(2000)
    expect(fired).toEqual([])
    expect(h.host.timers.armedIds(OWNER)).toEqual([])
  })
  it("rejects undeclared capabilities and calls without a mount", async () => {
    const errors: unknown[] = []
    const h = harness({onMount: async (_ev, s) => {
      try {await s.schedules.list()} catch (e) {errors.push(e)}
      try {await s.store.get("bad key!")} catch (e) {errors.push(e)}
    }, onUnmount() {}, onTimer() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    await h.clock.advance(10)
    expect(errors.map(e => (e as {code: string}).code)).toEqual(["CAPABILITY_NOT_DECLARED", "INVALID_ARGUMENT"])
  })
  it("batches log entries, console lines included, to POST B/code/logs", async () => {
    const h = harness({onMount: (_ev, s) => {s.log.info("ready", {pots: 2})}, onUnmount() {}, onTimer() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    await h.clock.advance(10)
    expect(h.hub.logs).toEqual([])
    await h.clock.advance(5000)
    expect(h.hub.logs).toContainEqual(expect.objectContaining({level: "info", kind: "api", msg: "ready", fields: {pots: 2}, runtime: "phone"}))
    expect(h.hub.of(`/api/v1/phone/perception/experiences/${SLUG}/code/logs`)[0].body).toMatchObject({mount_id: "mount_1"})
  })
})

describe("CodeRuntimeHost: limits and crash policy", () => {
  it("a handler over 2 s is logged, the context is rebuilt, and the next event still runs", async () => {
    const seen: number[] = []
    const h = harness({onSignal: async ev => {if (ev.seq === 1) await new Promise<void>(() => {}); seen.push(ev.seq)}, onMount() {}, onUnmount() {}, onTimer() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    await h.clock.advance(10)
    h.host.realityEvent(OWNER, signal(1), "e")
    h.host.realityEvent(OWNER, signal(2), "e")
    await h.clock.advance(2100)
    expect(h.app.restarts).toBe(1)
    await h.clock.advance(6000)
    expect(seen).toEqual([2])
    expect(h.app.launches).toBe(2)
    expect(h.host.pendingLogs(SLUG).concat(h.hub.logs as never[])).toContainEqual(expect.objectContaining({kind: "timeout", level: "error"}))
  })
  it("time waiting on the Hub does not count against the handler limit", async () => {
    const done: string[] = []
    const h = harness({onMount: async (_ev, s) => {await s.store.get("slow"); done.push("mount")}, onUnmount() {}, onTimer() {}, onSignal() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    let resolveSlow!: (v: unknown) => void
    h.hub.override = path => path.includes("/store/slow") ? new Promise(resolve => {resolveSlow = resolve}) : undefined
    h.mount()
    await h.clock.advance(5000)
    resolveSlow({value: null, rev: 0})
    await h.clock.advance(10)
    expect(done).toEqual(["mount"])
    expect(h.app.restarts).toBe(0)
  })
  it("three crashes in 10 minutes report health, unmount and suspend the Experience", async () => {
    const h = harness({onSignal: () => new Promise<void>(() => {}), onMount() {}, onUnmount() {}, onTimer() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    await h.clock.advance(10)
    for (let i = 1; i <= 4; i++) h.host.realityEvent(OWNER, signal(i), "e")
    await h.clock.advance(60_000)
    expect(h.hub.health).toHaveLength(1)
    expect(h.hub.health[0]).toMatchObject({mount_id: "mount_1", state: "suspended"})
    expect((h.hub.health[0] as {crashes: unknown[]}).crashes).toHaveLength(3)
    expect(h.unmounts).toEqual([[OWNER, "suspended"]])
    expect(h.host.isSuspended(SLUG)).toBe(true)
    expect(h.app.restarts).toBe(3)
  })
  it("a declared handler that the bundle does not export fails loading with CODE_HANDLER_MISSING", async () => {
    const h = harness({onMount() {}})
    h.mount()
    await h.clock.advance(11_000)
    expect([...h.host.pendingLogs(SLUG), ...h.hub.logs as never[]]).toContainEqual(expect.objectContaining({msg: expect.stringContaining("CODE_HANDLER_MISSING")}))
  })
  it("drops events over 120 per minute with a quota log", async () => {
    let count = 0
    const h = harness({onSignal: () => {count++}, onMount() {}, onUnmount() {}, onTimer() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
    h.mount()
    for (let i = 1; i <= 125; i++) h.host.realityEvent(OWNER, signal(i), "e")
    await h.clock.advance(100)
    await settle(1500)
    expect(count).toBe(120)
    expect([...h.host.pendingLogs(SLUG), ...h.hub.logs as never[]].filter(l => (l as {kind: string}).kind === "quota")).toHaveLength(5)
  })
})

describe("Reality material supplements", () => {
  const initial = (sequence = 1) => ({...signal(sequence), installation: ["install", "digest"], event: {...signal(sequence).event,
    rr_delivery: {event_id: "original-call", experience: SLUG, context: {frames: []}}}})
  const supplement = (sequence = 2, revision = 1) => ({...initial(sequence), type: "event", event: {...initial(sequence).event,
    rr_delivery: {phase: "supplement", call_id: "original-call", material_revision: revision, experience: SLUG, context: {frames: [{id: "later", jpeg: "private-bytes"}]}}}})
  const config = () => exampleConfig({phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["signal", "materials"]}})
  it("preserves mounted segment evidence and binds later materials without another wake", async () => {
    const seen: CodeEvent[] = []
    const h = harness({onSegment: ev => {seen.push(ev)}, onMaterials: ev => {seen.push(ev)}},
      exampleConfig({phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["segment", "materials"]}}))
    h.mount(); await h.clock.advance(10)
    const {event, ...envelope} = initial()
    h.host.realityEvent(OWNER, {...envelope, type: "segment", segment: {type: "segment.opened", segment_id: "s1", event}}, "boot")
    await h.clock.advance(10)
    expect(seen[0].type).toBe("segment")
    expect(seen[0].data).toMatchObject({wake: false, subscription_id: "pot-boiling", event})
    expect(h.host.realityEvent(OWNER, supplement(), "boot")?.accepted).toBe(true)
    await h.clock.advance(10)
    expect(seen.map(ev => ev.type)).toEqual(["segment", "materials"])
    expect(h.host.realityEvent(OWNER, {...supplement(3, 2), run_id: "retired"}, "boot")?.accepted).toBe(false)
  })
  it("dispatches onMaterials once without a second onSignal or app launch", async () => {
    const calls: string[] = []
    const h = harness({onSignal: () => {calls.push("signal")}, onMaterials: ev => {calls.push(`materials:${ev.data.call_id}:${ev.data.material_revision}`)}}, config())
    h.mount(); await h.clock.advance(10)
    expect(h.host.supportsMaterials(OWNER)).toBe(true)
    h.host.realityEvent(OWNER, initial(), "boot"); await h.clock.advance(10)
    const launches = h.app.launches
    expect(h.host.realityEvent(OWNER, supplement(), "boot")?.accepted).toBe(true)
    await h.clock.advance(10)
    h.host.realityEvent(OWNER, supplement(3), "boot"); await h.clock.advance(10)
    expect(calls).toEqual(["signal", "materials:original-call:1"])
    expect(h.app.launches).toBe(launches)
  })
  it("rejects unsupported, wrong run, installation and remounted calls", async () => {
    const h = harness({onSignal() {}, onMaterials() {}}, config())
    h.mount(); await h.clock.advance(10);h.host.realityEvent(OWNER, initial(), "boot");await h.clock.advance(10)
    expect(h.host.realityEvent(OWNER, {...supplement(), run_id: "retired-run"}, "boot")?.accepted).toBe(false)
    expect(h.host.realityEvent(OWNER, {...supplement(), installation: ["other", "digest"]}, "boot")?.accepted).toBe(false)
    h.mount({mount_id: "new-mount"});await h.clock.advance(10)
    expect(h.host.realityEvent(OWNER, supplement(), "boot")?.accepted).toBe(false)
    const old = harness({onSignal() {}}, exampleConfig({phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["signal"]}}))
    old.mount();await old.clock.advance(10);old.host.realityEvent(OWNER, initial(), "boot");await old.clock.advance(10)
    expect(old.host.supportsMaterials(OWNER)).toBe(false)
    expect(old.host.realityEvent(OWNER, supplement(), "boot")?.accepted).toBe(false)
  })
})
