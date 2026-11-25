import {expect, test} from "bun:test"
import type {UtteranceLock} from "../runtime-focus"
import {PerceptionBus, type PerceptionFrame} from "./bus"
import {VisualPreparation, type VisualPreparationPorts, type VisualPreparationScope} from "./visual-preparation"

const scope = (id = "u1", generation = 1): VisualPreparationScope => ({
  lock: Object.freeze({id, sessionId: "s1", activityId: "a1", createdAt: 1000}) as UtteranceLock,
  generation,
})
const flush = async () => {for (let i = 0; i < 8; i++) await Promise.resolve()}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no})
  return {promise, resolve, reject}
}
function fixture(sessions = false) {
  let time = 1000
  let current = true
  let scopeAllowed: VisualPreparationPorts["current"] = () => true
  let realtime = false
  let capsCalls = 0
  let captures = 0
  const caps = {connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "glasses-1"}
  let capability: VisualPreparationPorts["capabilities"] = async () => ({...caps})
  let frame: PerceptionFrame | undefined
  let pendingCapture: Promise<PerceptionFrame> | undefined
  const microphone: boolean[] = []
  const demand: Array<[boolean, boolean]> = []
  const prepared: string[] = [], released: string[] = []
  let sessionReady: Promise<boolean> | undefined
  const bus = new PerceptionBus({
    now: () => time,
    capture: async () => {captures++; return pendingCapture ?? frame ?? {data: `frame-${captures}`, mimeType: "image/jpeg", monotonicMs: time, captureLowerBoundMs: time, deviceId: caps.deviceId}},
    microphone: value => microphone.push(value),
    videoWanted: (wanted, continuous) => demand.push([wanted, continuous]),
    error: () => {},
  })
  const preparation = new VisualPreparation({bus, now: () => time,
    capabilities: () => {capsCalls++; return capability()},
    ...(sessions ? {
      prepareDeviceSession: (owner: string) => {prepared.push(owner); return sessionReady ?? Promise.resolve(true)},
      releaseDeviceSession: async (owner: string) => {released.push(owner)},
    } : {}),
    current: (scope, submitted) => current && scopeAllowed(scope, submitted), hasRealtimeExperience: () => realtime})
  return {bus, preparation, caps, microphone, demand, prepared, released,
    capsCalls: () => capsCalls, captures: () => captures,
    advance: (ms: number) => {time += ms}, setCurrent: (value: boolean) => {current = value},
    setScopeAllowed: (value: VisualPreparationPorts["current"]) => {scopeAllowed = value},
    setRealtime: (value: boolean) => {realtime = value},
    setCapability: (value: typeof capability) => {capability = value},
    setFrame: (value: PerceptionFrame) => {frame = value}, setCapture: (value: Promise<PerceptionFrame>) => {pendingCapture = value},
    setSessionReady: (value: Promise<boolean>) => {sessionReady = value}}
}

test("without session-preparation wiring ordinary partials stay camera-free while visual keywords still capture", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "可乐帮我")
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.wantsVideo()).toBe(false)
  expect(f.captures()).toBe(0)
  expect(f.prepared).toEqual([])
  f.preparation.observe(s, "可乐帮我看一下眼前是什么")
  await flush()
  await f.bus.tick()
  expect(f.preparation.getSnapshot()?.frame?.data).toBe("frame-1")
  expect(f.prepared).toEqual([])
  expect(f.microphone.every(value => !value)).toBe(true)
  f.preparation.finish(s)
  expect(f.bus.wantsVideo()).toBe(false)
})

test("routed nonvisual partial prepares only a device session and final releases it", async () => {
  const f = fixture(true), s = scope()
  f.preparation.observe(s, "可乐帮我")
  await flush()
  f.preparation.observe(s, "可乐帮我")
  await flush()
  expect(f.prepared).toEqual(["visual-session:1:u1"])
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.wantsVideo()).toBe(false)
  expect(f.captures()).toBe(0)
  expect(f.microphone.every(value => !value)).toBe(true)
  f.preparation.markSubmitted(s)
  expect(f.released).toEqual(f.prepared)
})

test("local visual partial starts camera demand while session readiness is still pending", async () => {
  const f = fixture(true), s = scope(), ready = deferred<boolean>()
  f.setSessionReady(ready.promise)
  f.preparation.observe(s, "可乐帮我")
  await flush()
  f.preparation.observe(s, "可乐帮我看一下这个")
  await flush()
  expect(f.bus.wantsVideo()).toBe(true)
  await f.bus.tick()
  expect(f.preparation.getSnapshot()?.frame?.data).toBe("frame-1")
  f.preparation.markSubmitted(s)
  f.setScopeAllowed((_scope, submitted) => submitted)
  f.preparation.reconcile()
  expect(f.released).toEqual([])
  ready.resolve(true)
  await flush()
  expect(f.released).toEqual([])
  expect(f.bus.wantsVideo()).toBe(true)
  f.preparation.finish(s)
  expect(f.released).toEqual(f.prepared)
})

test("existing guardian stream prevents session preparation and look preserves its demand", async () => {
  const f = fixture(true), s = scope()
  f.bus.subscribe({id: "guardian", video: {rule: {interval_ms: 1000}, frame: () => true}})
  f.preparation.observe(s, "可乐帮我")
  await flush()
  expect(f.prepared).toEqual([])
  f.preparation.observe(s, "看一下这个")
  await flush()
  f.preparation.markSubmitted(s)
  f.preparation.finish(s)
  expect(f.bus.ids()).toEqual(["guardian"])
  expect(f.demand).toEqual([[true, true]])
})

test("cancelled capability lookup cannot start a session later", async () => {
  const f = fixture(true), s = scope(), ready = deferred<typeof f.caps>()
  f.setCapability(() => ready.promise)
  f.preparation.observe(s, "可乐帮我")
  await flush()
  f.preparation.finish(s)
  ready.resolve({...f.caps})
  await flush()
  expect(f.prepared).toEqual([])
  expect(f.bus.wantsVideo()).toBe(false)
})

test("session preparation preserves permissions, scope ownership and device-change cleanup", async () => {
  for (const patch of [{connected: false}, {camera: false}, {simultaneousAudioVideo: false}, {deviceId: ""}]) {
    const f = fixture(true)
    Object.assign(f.caps, patch)
    f.preparation.observe(scope(), "可乐帮我")
    await flush()
    expect(f.prepared).toEqual([])
  }
  const f = fixture(true), first = scope(), next = scope("u2")
  f.preparation.observe(first, "可乐帮我")
  await flush()
  f.preparation.observe(next, "可乐我想问")
  await flush()
  expect(f.released).toEqual(["visual-session:1:u1"])
  f.preparation.finish(first)
  expect(f.released).toHaveLength(1)
  f.preparation.reconcile(true)
  await flush()
  expect(f.released).toHaveLength(1)
  f.caps.deviceId = "other-glasses"
  f.preparation.reconcile(true)
  await flush()
  expect(f.released).toEqual(f.prepared)
  expect(f.bus.wantsVideo()).toBe(false)
})

test("preparing is visible immediately and delayed capability checks never hold submission", async () => {
  const f = fixture(), s = scope()
  const readiness = deferred<typeof f.caps>()
  f.setCapability(() => readiness.promise)
  expect(f.preparation.observe(s, "持续帮我盯着锅")).toBeUndefined()
  expect(f.preparation.getSnapshot()).toMatchObject({scope: s, kind: "watch", text: "持续帮我盯着锅", submitted: false})
  expect(f.bus.wantsVideo()).toBe(false)
  expect(f.preparation.markSubmitted(s)).toBeUndefined()
  expect(f.preparation.getSnapshot()?.submitted).toBe(true)
  await flush()
  readiness.resolve({...f.caps})
  await flush()
  expect(f.bus.wantsVideo()).toBe(true)
  expect(f.microphone.every(value => !value)).toBe(true)
})

test("duplicate partials keep one subscriber and stable snapshot references", async () => {
  const f = fixture(), s = scope()
  const subscribe = f.preparation.subscribe, getSnapshot = f.preparation.getSnapshot
  let notifications = 0
  const stop = subscribe(() => {notifications++})
  f.preparation.observe(s, "看一下这是什么")
  await flush()
  const before = getSnapshot()
  f.preparation.observe({...s}, "看一下这是什么")
  f.preparation.reconcile()
  await flush()
  expect(f.bus.snapshot().video).toBe(1)
  expect(f.capsCalls()).toBe(1)
  expect(getSnapshot()).toBe(before)
  expect(f.preparation.subscribe).toBe(subscribe)
  expect(f.preparation.getSnapshot).toBe(getSnapshot)
  expect(notifications).toBe(1)
  stop()
})

test("ASR correction removes only unsubmitted preparation and ignores delayed capability results", async () => {
  const f = fixture(), s = scope(), readiness = deferred<typeof f.caps>()
  f.setCapability(() => readiness.promise)
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.preparation.observe(s, "今天几号")
  expect(f.preparation.getSnapshot()).toBeNull()
  readiness.resolve({...f.caps})
  await flush()
  expect(f.bus.snapshot().video).toBe(0)
})

test("accepted final cannot be changed by a late ASR partial or a new nonvisual utterance", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "持续帮我盯着锅")
  f.preparation.markSubmitted(s)
  await flush()
  f.preparation.observe(s, "今天几号")
  f.preparation.observe(scope("u2"), "今天几号")
  expect(f.preparation.getSnapshot()).toMatchObject({scope: s, text: "持续帮我盯着锅", submitted: true})
  expect(f.bus.snapshot().video).toBe(1)
  // Model/tool continuation length never expires preparation by wall-clock time.
  f.advance(120_000)
  f.preparation.reconcile()
  expect(f.preparation.getSnapshot()?.submitted).toBe(true)
})

test("a finished look cannot reappear from a late partial and block the next watch", async () => {
  const f = fixture(), look = scope(), watch = scope("u2")
  f.preparation.observe(look, "看一下这是什么")
  f.preparation.markSubmitted(look)
  await flush()
  await f.bus.tick()
  expect(f.preparation.getSnapshot()?.frame?.data).toBe("frame-1")
  // Its caller has delivered the frame/result for this request, not merely waited a timeout.
  f.preparation.finish(look)
  f.preparation.observe({...look}, "可乐帮我看一下")
  f.preparation.markSubmitted(look)
  expect(f.preparation.getSnapshot()).toBeNull()
  f.preparation.observe(watch, "持续帮我盯着屏幕")
  f.preparation.markSubmitted(watch)
  await flush()
  expect(f.preparation.getSnapshot()).toMatchObject({scope: watch, kind: "watch", submitted: true})
  expect(f.bus.snapshot().video).toBe(1)
})

test("a current new watch replaces the old look preparation without waiting for its Agent", async () => {
  const f = fixture(), previous = scope(), next = scope("u2")
  f.preparation.observe(previous, "看一下这是什么")
  f.preparation.markSubmitted(previous)
  await flush()
  f.preparation.observe(next, "持续帮我盯着屏幕")
  expect(f.preparation.getSnapshot()).toMatchObject({scope: next, kind: "watch", submitted: false})
  await flush()
  f.preparation.markSubmitted(next)
  // Late callbacks and termination of the previous input cannot cancel/recreate it.
  f.preparation.observe(previous, "看一下这是什么")
  f.preparation.finish(previous)
  expect(f.preparation.getSnapshot()).toMatchObject({scope: next, kind: "watch", submitted: true})
  expect(f.bus.ids()).toEqual(["visual-preparation:1:u2"])
})

test("a current visual input replaces only local watch preparation and leaves Runtime subscribers running", async () => {
  const f = fixture(), previous = scope(), next = scope("u2")
  f.bus.subscribe({id: "runtime:a1", video: {rule: {interval_ms: 3000}, frame: () => true}})
  f.preparation.observe(previous, "持续帮我盯着屏幕")
  f.preparation.markSubmitted(previous)
  await flush()
  f.preparation.observe(next, "看一下这是什么")
  await flush()
  expect(f.preparation.getSnapshot()).toMatchObject({scope: next, kind: "look", submitted: false})
  expect(f.bus.ids()).toEqual(["runtime:a1", "visual-preparation:1:u2"])
  expect(f.demand).toEqual([[true, true]])
})

test("nonvisual or invalid new inputs cannot replace an accepted watch", async () => {
  const f = fixture(), previous = scope(), next = scope("u2")
  f.preparation.observe(previous, "持续帮我盯着屏幕")
  f.preparation.markSubmitted(previous)
  await flush()
  for (const text of ["", "今天", "今天几号", "要不要持续帮我盯着屏幕"]) {
    f.preparation.observe(next, text)
    expect(f.preparation.getSnapshot()).toMatchObject({scope: previous, kind: "watch", submitted: true})
  }
  f.setScopeAllowed(candidate => candidate.lock === previous.lock)
  f.preparation.observe(next, "看一下这是什么")
  expect(f.preparation.getSnapshot()).toMatchObject({scope: previous, kind: "watch", submitted: true})
  f.setScopeAllowed(candidate => candidate.generation === previous.generation &&
    candidate.lock.sessionId === previous.lock.sessionId && candidate.lock.activityId === previous.lock.activityId)
  for (const invalid of [
    {...next, generation: 2},
    {...next, lock: {...next.lock, sessionId: "another-user-session"}},
    {...next, lock: {...next.lock, activityId: "another-activity"}},
  ]) {
    f.preparation.observe(invalid, "看一下这是什么")
    expect(f.preparation.getSnapshot()).toMatchObject({scope: previous, kind: "watch", submitted: true})
  }
})

test("existing realtime owner prevents a new watch from replacing a valid submitted look", async () => {
  const f = fixture(), previous = scope(), next = scope("u2")
  f.preparation.observe(previous, "看一下这是什么")
  f.preparation.markSubmitted(previous)
  await flush()
  f.setRealtime(true)
  f.preparation.observe(next, "持续帮我盯着锅")
  expect(f.preparation.getSnapshot()).toMatchObject({scope: previous, kind: "look", submitted: true})
  expect(f.bus.ids()).toEqual(["visual-preparation:1:u1"])
})

test("terminal completion blocks late preparation without cancelling a different request", async () => {
  const f = fixture(), previous = scope(), current = scope("u2")
  f.preparation.observe(current, "持续帮我盯着屏幕")
  f.preparation.markSubmitted(current)
  await flush()
  f.preparation.finish(previous)
  f.preparation.observe(previous, "看一下这是什么")
  f.preparation.markSubmitted(previous)
  expect(f.preparation.getSnapshot()).toMatchObject({scope: current, kind: "watch", submitted: true})
  f.preparation.finish(current)
  f.preparation.observe(previous, "看一下这是什么")
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})

test("formal watch handoff cannot be undone by a late ASR partial", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "持续帮我盯着锅")
  f.preparation.markSubmitted(s)
  await flush()
  f.bus.subscribe({id: "runtime:a1", video: {rule: {interval_ms: 1000}, frame: () => true}})
  f.preparation.finish(s)
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.ids()).toEqual(["runtime:a1"])
  expect(f.demand).toEqual([[true, true]])
})

test("new nonvisual utterance cancels an older unsubmitted preparation", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.preparation.observe(scope("u2"), "今天几号")
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})

test("each failed camera prerequisite suppresses capture without prompting for permission", async () => {
  for (const patch of [{connected: false}, {camera: false}, {simultaneousAudioVideo: false}, {deviceId: ""}]) {
    const f = fixture()
    Object.assign(f.caps, patch)
    f.preparation.observe(scope(), "持续帮我盯着锅")
    await flush()
    await f.bus.tick()
    expect(f.preparation.getSnapshot()).toBeNull()
    expect(f.captures()).toBe(0)
    expect(f.bus.snapshot().video).toBe(0)
  }
})

test("existing realtime Experience blocks watch preparation but ordinary look remains available", async () => {
  const f = fixture(), s = scope()
  f.setRealtime(true)
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.capsCalls()).toBe(0)
  f.preparation.observe(s, "看一下这是什么")
  await flush()
  expect(f.preparation.getSnapshot()?.kind).toBe("look")
  expect(f.bus.snapshot().video).toBe(1)
  expect(f.demand).toEqual([[true, false]])
})

test("realtime Experience starting during capability check wins the race", async () => {
  const f = fixture(), s = scope(), readiness = deferred<typeof f.caps>()
  f.setCapability(() => readiness.promise)
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.setRealtime(true)
  readiness.resolve({...f.caps})
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})

test("realtime guard is checked again for an active preparation and leaves other camera owners intact", async () => {
  const f = fixture(), s = scope()
  f.bus.subscribe({id: "existing-owner", video: {rule: {interval_ms: 3000}, frame: () => true}})
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.setRealtime(true)
  f.preparation.reconcile()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.ids()).toEqual(["existing-owner"])
  expect(f.demand).toEqual([[true, true]])
})

test("same utterance switching look to watch updates camera demand without closing the source", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "看一下这是什么")
  await flush()
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  expect(f.demand).toEqual([[true, false], [true, true]])
  expect(f.bus.snapshot().video).toBe(1)
  expect(f.capsCalls()).toBe(1)
})

test("preview is bounded to one proven newest frame without model or audio delivery", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  await f.bus.tick()
  const first = f.preparation.getSnapshot()?.frame
  expect(first?.data).toBe("frame-1")
  f.advance(1000)
  await f.bus.tick()
  const latest = f.preparation.getSnapshot()?.frame
  expect(latest?.data).toBe("frame-2")
  expect(latest).not.toBe(first)
  expect(f.bus.snapshot().audioSinks).toBe(0)
  expect(f.microphone.every(value => !value)).toBe(true)
})

test("stale capture bounds and wrong/unknown devices cannot enter the preparation preview", async () => {
  for (const frame of [
    {data: "old", mimeType: "image/jpeg" as const, monotonicMs: 1000, captureLowerBoundMs: -1, deviceId: "glasses-1"},
    {data: "other", mimeType: "image/jpeg" as const, monotonicMs: 1000, deviceId: "glasses-2"},
    {data: "unknown", mimeType: "image/jpeg" as const, monotonicMs: 1000},
  ]) {
    const f = fixture()
    f.setFrame(frame)
    f.preparation.observe(scope(), "持续帮我盯着锅")
    await flush()
    await f.bus.tick()
    expect(f.preparation.getSnapshot()?.frame).toBeUndefined()
  }
})

test("cancelled scope never receives an in-flight frame", async () => {
  const f = fixture(), s = scope(), capture = deferred<PerceptionFrame>()
  f.setCapture(capture.promise)
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  const tick = f.bus.tick()
  f.preparation.finish(s)
  capture.resolve({data: "late", mimeType: "image/jpeg", monotonicMs: 1000, deviceId: "glasses-1"})
  await tick
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})

test("account/connection changes release scope synchronously and device changes recheck capabilities", async () => {
  const f = fixture(), s = scope()
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.caps.connected = false
  f.preparation.reconcile(true)
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
  f.caps.connected = true
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.setCurrent(false)
  f.preparation.reconcile()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})

test("formal handoff preserves shared camera and microphone subscribers", async () => {
  const f = fixture(), s = scope()
  let audio = 0
  f.bus.subscribe({id: "resident-voice", audio: {pcm: () => {audio++}}})
  f.preparation.observe(s, "持续帮我盯着锅")
  await flush()
  f.bus.subscribe({id: "runtime:a1", video: {rule: {interval_ms: 1000}, frame: () => true}})
  f.preparation.finish(s)
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.ids()).toEqual(["resident-voice", "runtime:a1"])
  expect(f.demand).toEqual([[true, true]])
  f.bus.pcm(new Uint8Array(640))
  expect(audio).toBe(1)
  expect(f.microphone.at(-1)).toBe(true)
})

test("capability errors and throwing preview observers do not escape into input", async () => {
  const f = fixture()
  f.setCapability(() => {throw new Error("device unavailable")})
  f.preparation.subscribe(() => {throw new Error("observer failed")})
  expect(() => f.preparation.observe(scope(), "持续帮我盯着锅")).not.toThrow()
  await flush()
  expect(f.preparation.getSnapshot()).toBeNull()
  expect(f.bus.snapshot().video).toBe(0)
})
