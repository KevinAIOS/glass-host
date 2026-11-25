import {expect, test} from "bun:test"
import {PerceptionBus, type PerceptionFrame, type Subscriber} from "./bus"
import {ruleFromFps, ruleFromObservationPolicy} from "./sampling"

function fixture(options: {floorMs?: number} = {}) {
  let time = 1000
  let captures = 0
  let frameDiff = 0.5
  let microphone = false
  const errors: unknown[] = []
  const timers: Array<{id: number; fn: () => void; at: number}> = []
  let nextTimer = 1
  const bus = new PerceptionBus({
    now: () => time,
    capture: async () => {captures++; return {data: `frame-${captures}`, mimeType: "image/jpeg", monotonicMs: time, frameDiff}},
    microphone: value => {microphone = value},
    error: value => errors.push(value),
    timer: {
      setTimeout: (fn, ms) => {const id = nextTimer++; timers.push({id, fn, at: time + ms}); return id},
      clearTimeout: id => {const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1)},
    },
    floorMs: options.floorMs,
  })
  const received = new Map<string, PerceptionFrame[]>()
  const subscriber = (id: string, rule = ruleFromFps(2), accept: () => boolean = () => true): Subscriber => ({
    id,
    video: {rule, frame: frame => {if (!accept()) return false; received.set(id, [...(received.get(id) ?? []), frame]); return true}},
  })
  return {
    bus, received, errors,
    subscriber,
    setTime: (value: number) => {time = value}, advance: (ms: number) => {time += ms},
    captures: () => captures, setDiff: (value: number) => {frameDiff = value}, microphone: () => microphone,
    timers, runDueTimers: async () => {for (const t of timers.splice(0).filter(t => t.at <= time)) {t.fn(); await Promise.resolve()}},
  }
}

test("a temporary look shares video demand without acquiring a continuous camera lease", () => {
  const demands: Array<[boolean, boolean | undefined]> = []
  const bus = new PerceptionBus({now: () => 1000, capture: async () => ({data: "frame", mimeType: "image/jpeg", monotonicMs: 1000}),
    microphone: () => {}, error: () => {}, videoWanted: (wanted, continuous) => demands.push([wanted, continuous])})
  const video = {rule: ruleFromFps(1), frame: () => true}
  const removeLook = bus.subscribe({id: "look", video: {...video, temporary: true}})
  const removeGuardian = bus.subscribe({id: "guardian", video})
  removeLook()
  removeGuardian()
  expect(demands).toEqual([[true, false], [true, true], [false, false]])
})

test("guardian stopping during a look removes only the continuous camera lease", () => {
  const demands: Array<[boolean, boolean | undefined]> = []
  const bus = new PerceptionBus({now: () => 1000, capture: async () => ({data: "frame", mimeType: "image/jpeg", monotonicMs: 1000}),
    microphone: () => {}, error: () => {}, videoWanted: (wanted, continuous) => demands.push([wanted, continuous])})
  const video = {rule: ruleFromFps(1), frame: () => true}
  bus.subscribe({id: "guardian", video})
  bus.subscribe({id: "look", video: {...video, temporary: true}})
  bus.unsubscribe("guardian")
  bus.close()
  expect(demands).toEqual([[true, true], [true, false], [false, false]])
})

test("two subscribers wanting a frame at the same tick share one capture", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("miniapp", ruleFromFps(2)))
  f.bus.subscribe(f.subscriber("runtime", ruleFromObservationPolicy({visual: {source_enabled: true, interval_rule: {enabled: true, interval_ms: 1000}}})))
  for (let i = 0; i < 10; i++) {f.setTime(1000 + i * 1000); await f.bus.tick()}
  expect(f.captures()).toBe(10)
  expect(f.received.get("miniapp")).toHaveLength(10)
  expect(f.received.get("runtime")).toHaveLength(10)
})

test("a change-only subscriber rides the same capture and only takes changed frames", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("a", ruleFromFps(1)))
  f.bus.subscribe(f.subscriber("b", ruleFromObservationPolicy({visual: {source_enabled: true, change_rule: {enabled: true, min_interval_ms: 1000, frame_diff_threshold: 0.4}}})))
  f.setTime(1100); await f.bus.tick()
  expect(f.captures()).toBe(1); expect(f.received.get("a")).toHaveLength(1); expect(f.received.get("b")).toHaveLength(1)
  f.setDiff(0.1); f.setTime(2100); await f.bus.tick()
  expect(f.captures()).toBe(2); expect(f.received.get("a")).toHaveLength(2); expect(f.received.get("b")).toHaveLength(1)
  f.setDiff(0.8); f.setTime(3100); await f.bus.tick()
  expect(f.captures()).toBe(3); expect(f.received.get("b")).toHaveLength(2)
})

test("a faster subscriber sets the pace; the slower one is not delivered early", async () => {
  const f = fixture({floorMs: 40})
  f.bus.subscribe(f.subscriber("fast", ruleFromFps(7)))
  f.bus.subscribe(f.subscriber("slow", ruleFromFps(1)))
  for (let i = 0; i <= 14; i++) {f.setTime(1000 + i * 143); await f.bus.tick()}
  expect(f.captures()).toBe(15)
  expect(f.received.get("fast")).toHaveLength(15)
  expect(f.received.get("slow")!.length).toBeLessThanOrEqual(3)
  expect(f.received.get("slow")!.length).toBeGreaterThanOrEqual(2)
})

test("a rejected frame leaves the subscriber's clock alone so it is retried next tick", async () => {
  const f = fixture()
  let accept = false
  f.bus.subscribe(f.subscriber("a", ruleFromFps(1), () => accept))
  f.setTime(1000); await f.bus.tick()
  expect(f.captures()).toBe(1); expect(f.received.get("a")).toBeUndefined()
  accept = true
  f.setTime(1250); await f.bus.tick()
  expect(f.captures()).toBe(1) // its own period has not elapsed yet
  f.setTime(2000); await f.bus.tick()
  expect(f.captures()).toBe(2); expect(f.received.get("a")).toHaveLength(1)
})

test("boost samples faster for a while and then falls back to the rule", async () => {
  const f = fixture({floorMs: 40})
  f.bus.subscribe(f.subscriber("agent", ruleFromFps(1)))
  f.setTime(1000); await f.bus.tick()
  expect(f.bus.boost("agent", {intervalMs: 100, durationMs: 500})).toBe(true)
  for (let i = 1; i <= 5; i++) {f.setTime(1000 + i * 100); await f.bus.tick()}
  expect(f.received.get("agent")).toHaveLength(5) // 1100..1400 boosted; the deadline at 1500 is exclusive
  for (let i = 6; i <= 9; i++) {f.setTime(1000 + i * 100); await f.bus.tick()}
  expect(f.received.get("agent")).toHaveLength(5)
  f.setTime(2000); await f.bus.tick()
  expect(f.received.get("agent")).toHaveLength(5) // back on the 1 fps rule: 1000 ms since the last frame at 1400
  f.setTime(2400); await f.bus.tick()
  expect(f.received.get("agent")).toHaveLength(6)
  expect(f.bus.boost("missing", {intervalMs: 100, durationMs: 500})).toBe(false)
})

test("speech onset pulls a boosted subscriber's deadline forward with a bounded hold", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("a", ruleFromObservationPolicy({
    visual: {source_enabled: true, interval_rule: {enabled: true, interval_ms: 10000}},
    conditional: {enabled: true, speech_visual_boost: {enabled: true, active_interval_ms: 500, post_speech_hold_ms: 1000}},
  })))
  f.setTime(1000); await f.bus.tick(); expect(f.captures()).toBe(1)
  f.setTime(1300); await f.bus.tick(); expect(f.captures()).toBe(1)
  f.bus.speak(true)
  f.setTime(1600); await f.bus.tick(); expect(f.captures()).toBe(2)
  f.setTime(2100); await f.bus.tick(); expect(f.captures()).toBe(3)
  f.bus.speak(false)
  f.setTime(2600); await f.bus.tick(); expect(f.captures()).toBe(4)
  f.setTime(3200); await f.bus.tick(); expect(f.captures()).toBe(4)
})

test("audio fans out once per distinct sink and the microphone follows the sinks", () => {
  const f = fixture()
  const got: Array<[string, number, number, number]> = []
  const shared = {pcm: (bytes: Uint8Array, s: number, e: number) => got.push(["shared", bytes.length, s, e])}
  const other = {pcm: (bytes: Uint8Array, s: number, e: number) => got.push(["other", bytes.length, s, e])}
  expect(f.microphone()).toBe(false)
  f.bus.subscribe({id: "r1", audio: shared}); f.bus.subscribe({id: "r2", audio: shared}); f.bus.subscribe({id: "m", audio: other})
  expect(f.microphone()).toBe(true)
  f.setTime(1400); f.bus.pcm(new Uint8Array(6400))
  expect(got).toEqual([["shared", 6400, 1200, 1400], ["other", 6400, 1200, 1400]])
  f.bus.unsubscribe("r1"); f.bus.unsubscribe("r2"); expect(f.microphone()).toBe(true)
  f.bus.unsubscribe("m"); expect(f.microphone()).toBe(false)
})

test("pause releases the microphone, drops PCM and stops capturing; resume restores both", async () => {
  const f = fixture()
  let paused = 0
  f.bus.subscribe({id: "a", audio: {pcm: () => {}, paused: () => {paused++}}, video: {rule: ruleFromFps(1), frame: () => true}})
  expect(f.microphone()).toBe(true)
  f.bus.pause()
  expect(f.microphone()).toBe(false); expect(paused).toBe(1)
  f.setTime(5000); await f.bus.tick(); expect(f.captures()).toBe(0)
  f.bus.resume()
  expect(f.microphone()).toBe(true)
  await f.bus.tick(); expect(f.captures()).toBe(1)
})

test("a subscriber removed during a capture is not delivered; capture errors are reported", async () => {
  const f = fixture()
  const unsubscribe = f.bus.subscribe(f.subscriber("a", ruleFromFps(1)))
  const pending = f.bus.tick()
  unsubscribe()
  await pending
  expect(f.captures()).toBe(1); expect(f.received.get("a")).toBeUndefined()
  const failing = new PerceptionBus({now: () => 1, capture: async () => {throw new Error("CAMERA_BUSY")}, microphone: () => {}, error: e => f.errors.push(e)})
  failing.subscribe({id: "x", video: {rule: ruleFromFps(1), frame: () => true}})
  await failing.tick()
  expect(failing.snapshot().errors).toBe(1); expect(f.errors).toHaveLength(1)
})

test("video demand is announced once on the first subscriber and once when the last leaves; capture errors back off", async () => {
  const wanted: boolean[] = []
  let fail = true
  let time = 1000
  const bus = new PerceptionBus({now: () => time, capture: async () => {if (fail) throw new Error("CAMERA_BUSY"); return {data: "x", mimeType: "image/jpeg", monotonicMs: time}},
    microphone: () => {}, error: () => {}, videoWanted: value => wanted.push(value)})
  const a = bus.subscribe({id: "a", video: {rule: ruleFromFps(2), frame: () => true}})
  bus.subscribe({id: "b", video: {rule: ruleFromFps(2), frame: () => true}})
  bus.subscribe({id: "c", audio: {pcm: () => {}}})
  expect(wanted).toEqual([true])
  await bus.tick(); expect(bus.snapshot().errors).toBe(1)
  time = 1500; await bus.tick(); expect(bus.snapshot().errors).toBe(1) // backing off
  fail = false; time = 2000; await bus.tick(); expect(bus.snapshot().captures).toBe(1)
  a(); expect(wanted).toEqual([true])
  bus.unsubscribe("b"); expect(wanted).toEqual([true, false])
  bus.subscribe({id: "d", video: {rule: ruleFromFps(2), frame: () => true}}); bus.close()
  expect(wanted).toEqual([true, false, true, false])
})

test("the bus arms its own timer from the shortest deadline and never below the floor", async () => {
  const f = fixture({floorMs: 40})
  expect(f.bus.nextTickInMs()).toBeNull()
  f.bus.subscribe(f.subscriber("slow", ruleFromFps(1)))
  expect(f.timers).toHaveLength(1)
  f.advance(40); await f.runDueTimers()
  expect(f.captures()).toBe(1)
  expect(f.bus.nextTickInMs()).toBe(250)
  f.bus.subscribe(f.subscriber("fast", ruleFromFps(24)))
  expect(f.bus.nextTickInMs()).toBe(40)
  f.bus.close()
  expect(f.timers).toHaveLength(0); expect(f.bus.snapshot().subscribers).toBe(0); expect(f.microphone()).toBe(false)
})

test("re-subscribing the same id while a capture is in flight still delivers that frame", async () => {
  const f = fixture()
  const rule = ruleFromObservationPolicy({visual: {source_enabled: true, interval_rule: {enabled: true, interval_ms: 3000}}})
  f.bus.subscribe(f.subscriber("runtime:a", rule))
  const tick = f.bus.tick()
  // RuntimePerception re-subscribes on every Workbench update, often mid-capture.
  f.bus.subscribe(f.subscriber("runtime:a", rule))
  await tick
  expect(f.received.get("runtime:a")?.length).toBe(1)
  // The clock survived too: the next frame waits for the interval.
  f.advance(1000); await f.bus.tick()
  expect(f.received.get("runtime:a")?.length).toBe(1)
  f.advance(2000); await f.bus.tick()
  expect(f.received.get("runtime:a")?.length).toBe(2)
})

test("unsubscribing while a capture is in flight drops that subscriber's frame", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("a", ruleFromFps(1)))
  const tick = f.bus.tick()
  f.bus.unsubscribe("a")
  f.bus.subscribe(f.subscriber("a", ruleFromFps(1)))
  await tick
  expect(f.received.get("a")).toBeUndefined()
})


test("look requests a frame immediately through the one Bus source, without waiting for the declared 3 s timer", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("guardian", ruleFromObservationPolicy({visual: {source_enabled: true, interval_rule: {enabled: true, interval_ms: 3000}}})))
  const frame = await (f.bus as any).requestFrame({maxAgeMs: 1000})
  expect(frame.data).toBe("frame-1")
  expect(f.captures()).toBe(1)
  expect(f.received.get("guardian")).toHaveLength(1)
})

test("a second look reuses a proven latest frame up to 1 s old and never opens a second capture", async () => {
  const f = fixture()
  f.bus.subscribe(f.subscriber("guardian"))
  await f.bus.tick()
  f.advance(900)
  expect((await (f.bus as any).requestFrame({maxAgeMs: 1000})).data).toBe("frame-1")
  expect(f.captures()).toBe(1)
  f.advance(101)
  expect((await (f.bus as any).requestFrame({maxAgeMs: 1000})).data).toBe("frame-2")
  expect(f.captures()).toBe(2)
})

const flushPhases = async () => {for (let i = 0; i < 30; i++) await Promise.resolve()}
function phasedCapture() {
  let time = 1000, active = 0, maxActive = 0
  const calls: Array<{raw: PerceptionFrame; ready(): void; finish(): void; fail(): void}> = []
  const received: PerceptionFrame[] = [], errors: unknown[] = []
  const bus = new PerceptionBus({now: () => time, microphone: () => {}, error: error => {errors.push(error)},
    capture: ready => {
      active++; maxActive = Math.max(active, maxActive)
      const raw: PerceptionFrame = {data: `frame-${calls.length + 1}`, mimeType: "image/jpeg", monotonicMs: time,
        captureLowerBoundMs: time, deviceId: "isolated"}
      let resolve!: (frame: PerceptionFrame) => void, reject!: (error: Error) => void
      const full = new Promise<PerceptionFrame>((ok, fail) => {resolve = ok; reject = fail})
      calls.push({raw, ready: () => ready?.(raw), finish: () => {resolve({...raw, frameDiff: 0.8})}, fail: () => {reject(Error("FULL_FAILED"))}})
      return full.finally(() => {active--})
    }})
  const subscribe = () => bus.subscribe({id: "guardian", video: {rule: ruleFromFps(1), frame: frame => {received.push(frame); return true}}})
  subscribe()
  return {bus, calls, received, errors, subscribe, maxActive: () => maxActive, setTime: (value: number) => {time = value}}
}

test("ready JPEG serves looks while default requests, guardian delivery and capture metrics wait for full", async () => {
  const f = phasedCapture(), tick = f.bus.tick()
  let full: PerceptionFrame | undefined
  const defaultRequest = f.bus.requestFrame().then(frame => {full = frame})
  const rawRequest = f.bus.requestFrame({stage: "ready"})
  await flushPhases(); f.calls[0].ready()
  const raw = await rawRequest
  expect(raw).toBe(f.calls[0].raw); expect(raw.frameDiff).toBeUndefined()
  expect(full).toBeUndefined(); expect(f.received).toHaveLength(0); expect(f.bus.snapshot().captures).toBe(0)
  await f.bus.tick()
  expect(await f.bus.requestFrame({stage: "ready"})).toBe(raw)
  expect(f.calls).toHaveLength(1)
  f.calls[0].finish(); await Promise.all([tick, defaultRequest])
  expect(full?.frameDiff).toBe(0.8); expect(f.received).toEqual([full!]); expect(f.bus.snapshot().captures).toBe(1)
  expect((await f.bus.requestFrame()).frameDiff).toBe(0.8)
  expect(f.maxActive()).toBe(1)
})

test("a JPEG older than 1 s cannot start a second capture until the original full phase finishes", async () => {
  const f = phasedCapture(), tick = f.bus.tick(); await flushPhases(); f.calls[0].ready()
  f.setTime(2001)
  let raw: PerceptionFrame | undefined
  const request = f.bus.requestFrame({stage: "ready"}).then(frame => {raw = frame})
  await flushPhases(); await f.bus.tick()
  expect(raw).toBeUndefined(); expect(f.calls).toHaveLength(1)
  f.calls[0].finish(); await tick; await flushPhases()
  expect(f.calls).toHaveLength(2); expect(raw).toBeUndefined()
  f.calls[1].ready(); await request
  expect(raw).toMatchObject({data: "frame-2", monotonicMs: 2001, captureLowerBoundMs: 2001})
  f.calls[1].finish(); await flushPhases()
  expect(f.maxActive()).toBe(1)
  expect(f.received.map(frame => frame.frameDiff)).toEqual([0.8, 0.8])
})

test("cancelled stale-ready waiters cannot trigger a later refresh or interrupt guardian full work", async () => {
  const f = phasedCapture(), tick = f.bus.tick(); await flushPhases(); f.calls[0].ready(); f.setTime(2001)
  const abort = new AbortController(), request = f.bus.requestFrame({stage: "ready", signal: abort.signal}).catch(error => error)
  await flushPhases(); abort.abort()
  expect(await request).toMatchObject({message: "OPERATION_CANCELLED"})
  expect(f.calls).toHaveLength(1); expect(f.received).toHaveLength(0)
  f.calls[0].finish(); await tick; await flushPhases()
  expect(f.calls).toHaveLength(1); expect(f.received[0].frameDiff).toBe(0.8)
  expect(f.errors).toHaveLength(0)
})

test.each(["pause", "close", "unsubscribe"] as const)("%s invalidates pending JPEG readiness even if video demand returns before full completion", async change => {
  const f = phasedCapture(), tick = f.bus.tick()
  const rawRequest = f.bus.requestFrame({stage: "ready"}).catch(error => error)
  const fullRequest = f.bus.requestFrame().catch(error => error)
  await flushPhases()
  if (change === "pause") {f.bus.pause(); f.bus.resume()}
  else if (change === "close") {f.bus.close(); f.subscribe()}
  else {f.bus.unsubscribe("guardian"); f.subscribe()}
  expect(await rawRequest).toMatchObject({message: "OPERATION_CANCELLED"})
  f.calls[0].ready(); f.calls[0].finish(); await tick
  expect(await fullRequest).toMatchObject({message: "VIDEO_NOT_WANTED"})
  expect(f.received).toHaveLength(0)
  const next = f.bus.requestFrame({stage: "ready"}); await flushPhases()
  expect(f.calls).toHaveLength(2)
  f.calls[1].ready(); expect((await next).data).toBe("frame-2")
  f.calls[1].finish(); await flushPhases()
})

test.each(["pause", "close", "unsubscribe"] as const)("%s cannot reuse an already-ready JPEG from the old capture generation", async change => {
  const f = phasedCapture(), tick = f.bus.tick(); await flushPhases(); f.calls[0].ready()
  expect((await f.bus.requestFrame({stage: "ready"})).data).toBe("frame-1")
  f.setTime(2000) // Old JPEG still meets the exact 1 s bound; guardian's next interval is due.
  if (change === "pause") {f.bus.pause(); f.bus.resume()}
  else if (change === "close") {f.bus.close(); f.subscribe()}
  else {f.bus.unsubscribe("guardian"); f.subscribe()}
  let delivered: PerceptionFrame | undefined
  const next = f.bus.requestFrame({stage: "ready"}).then(frame => {delivered = frame})
  const nextFull = f.bus.requestFrame()
  await flushPhases()
  expect(delivered).toBeUndefined(); expect(f.calls).toHaveLength(1)
  f.calls[0].finish(); await tick; await flushPhases()
  expect(f.calls).toHaveLength(2); expect(delivered).toBeUndefined(); expect(f.received).toHaveLength(0)
  f.calls[1].ready(); await next
  expect(delivered?.data).toBe("frame-2")
  f.calls[1].finish(); expect((await nextFull).data).toBe("frame-2")
  expect(f.received.map(frame => frame.data)).toEqual(["frame-2"])
  expect(f.maxActive()).toBe(1)
})

test.each([false, true])("look boundary preserves default full/guardian but refuses old ready and its later cache refill (ready=%s)", async earlyReady => {
  const f = phasedCapture(), tick = f.bus.tick(); await flushPhases()
  const oldReady = f.bus.requestFrame({stage: "ready"}).catch(error => error)
  if (earlyReady) {f.calls[0].ready(); expect((await oldReady).data).toBe("frame-1")}
  f.setTime(2000)
  f.bus.invalidateReadyFrames()
  if (!earlyReady) expect(await oldReady).toMatchObject({message: "OPERATION_CANCELLED"})
  const originalFull = f.bus.requestFrame()
  let nextReady: PerceptionFrame | undefined
  const next = f.bus.requestFrame({stage: "ready"}).then(frame => {nextReady = frame})
  f.calls[0].ready(); await flushPhases()
  expect(nextReady).toBeUndefined(); expect(f.calls).toHaveLength(1); expect(f.received).toHaveLength(0)
  f.calls[0].finish(); await tick
  expect((await originalFull).data).toBe("frame-1")
  expect(f.received.map(frame => frame.frameDiff)).toEqual([0.8])
  await flushPhases()
  expect(nextReady).toBeUndefined(); expect(f.calls).toHaveLength(2)
  f.calls[1].ready(); await next
  expect(nextReady?.data).toBe("frame-2")
  f.calls[1].finish(); await flushPhases()
  expect(f.received.map(frame => frame.frameDiff)).toEqual([0.8, 0.8])
  expect(f.maxActive()).toBe(1)
})

test("look boundary cancels a stale-ready wait immediately without ending guardian full capture", async () => {
  const f = phasedCapture(), tick = f.bus.tick(); await flushPhases(); f.calls[0].ready(); f.setTime(2001)
  const stale = f.bus.requestFrame({stage: "ready"}).catch(error => error)
  await flushPhases(); f.bus.invalidateReadyFrames()
  expect(await stale).toMatchObject({message: "OPERATION_CANCELLED"})
  expect(f.calls).toHaveLength(1); expect(f.received).toHaveLength(0)
  f.calls[0].finish(); await tick
  expect(f.calls).toHaveLength(1); expect(f.received[0].frameDiff).toBe(0.8)
})

test.each([false, true])("full failure reports once, rejects an undelivered ready phase and clears failed raw cache (ready=%s)", async earlyReady => {
  const f = phasedCapture(), tick = f.bus.tick()
  const rawRequest = f.bus.requestFrame({stage: "ready"}).catch(error => error)
  const fullRequest = f.bus.requestFrame().catch(error => error)
  await flushPhases()
  if (earlyReady) f.calls[0].ready()
  f.calls[0].fail(); await tick
  expect(await fullRequest).toMatchObject({message: "FULL_FAILED"})
  expect(await rawRequest).toMatchObject(earlyReady ? {data: "frame-1"} : {message: "FULL_FAILED"})
  expect(f.received).toHaveLength(0); expect(f.errors).toHaveLength(1)
  expect(f.bus.snapshot()).toMatchObject({captures: 0, errors: 1})
  const next = f.bus.requestFrame({stage: "ready"}); await flushPhases()
  expect(f.calls).toHaveLength(2)
  f.calls[1].ready(); expect((await next).data).toBe("frame-2")
  f.calls[1].finish(); await flushPhases()
  expect(f.maxActive()).toBe(1)
})

test("shared camera demand uses the fastest continuous subscriber and clears after release", () => {
  const rates: Array<[boolean, boolean, number | undefined]> = []
  const bus = new PerceptionBus({now: () => 0, capture: async () => {throw new Error("unused")}, microphone: () => {}, error: () => {},
    videoWanted: (wanted, continuous, fps) => rates.push([wanted, continuous, fps])})
  const slow = bus.subscribe({id: "slow", video: {rule: {interval_ms: 1000}, frame: () => true}})
  const fast = bus.subscribe({id: "guardian", video: {rule: {interval_ms: 210, min_period_ms: 250}, frame: () => true}})
  bus.subscribe({id: "temporary", video: {temporary: true, rule: {interval_ms: 50}, frame: () => true}})
  expect(rates.at(-1)).toEqual([true, true, 4])
  fast()
  expect(rates.at(-1)).toEqual([true, true, 2])
  slow()
  expect(rates.at(-1)).toEqual([true, false, 2])
  bus.close()
  expect(rates.at(-1)).toEqual([false, false, 2])
})

test("camera rate demand follows rule changes and explicit boosts", () => {
  const rates: number[] = []
  const bus = new PerceptionBus({floorMs: 42, now: () => 0, capture: async () => {throw new Error("unused")}, microphone: () => {}, error: () => {},
    videoWanted: (_wanted, _continuous, fps) => rates.push(fps!)})
  bus.subscribe({id: "guardian", video: {rule: {interval_ms: 1000}, frame: () => true}})
  bus.setRule("guardian", {interval_ms: 250})
  expect(rates.at(-1)).toBe(4)
  bus.boost("guardian", {intervalMs: 125, durationMs: 500})
  expect(rates.at(-1)).toBe(8)
  bus.clearBoost("guardian")
  expect(rates.at(-1)).toBe(4)
})

test("source driven cloud starts on timer, then captures new notifications without changing ordinary cadence", async()=>{
 const f=fixture();const cloud=f.subscriber("cloud");cloud.video!.sourceDriven=true
 f.bus.subscribe(cloud);f.bus.subscribe(f.subscriber("pill",ruleFromFps(1)))
 await f.bus.tick();expect(f.captures()).toBe(1) // bootstrap still opens shared source
 f.advance(510);f.bus.frameAvailable("meta:1:1");await new Promise(r=>setTimeout(r,0))
 expect(f.captures()).toBe(2);expect(f.received.get("cloud")!.length).toBe(2);expect(f.received.get("pill")!.length).toBe(1)
 f.bus.frameAvailable("meta:1:1");await new Promise(r=>setTimeout(r,0));expect(f.captures()).toBe(2)
 f.advance(500);await f.bus.tick();expect(f.received.get("cloud")!.length).toBe(2);expect(f.received.get("pill")!.length).toBe(2)
 f.bus.frameAvailable("meta:1:2");await new Promise(r=>setTimeout(r,0));expect(f.received.get("cloud")!.at(-1)!.monotonicMs).toBe(2010)
 f.bus.pause();f.advance(1000);f.bus.frameAvailable("meta:1:3");expect(f.captures()).toBe(4)
 f.bus.close();f.bus.frameAvailable("meta:1:4");expect(f.captures()).toBe(4)
})
test("source notification burst retains only one followup capture and never changes original timestamps",async()=>{
 let now=1000,captures=0,resolve!:(v:PerceptionFrame)=>void;const got:PerceptionFrame[]=[]
 const bus=new PerceptionBus({now:()=>now,microphone(){},error(e){throw e},capture:async()=>{captures++;return await new Promise(r=>{resolve=r})}})
 bus.subscribe({id:"cloud",video:{sourceDriven:true,rule:ruleFromFps(2),frame:f=>{got.push(f);return true}}})
 bus.frameAvailable("1");await Promise.resolve();bus.frameAvailable("2");bus.frameAvailable("3")
 expect(captures).toBe(1);resolve({data:"a",mimeType:"image/jpeg",monotonicMs:995});await new Promise(r=>setTimeout(r,0))
 expect(captures).toBe(1);expect(got[0].monotonicMs).toBe(995)
 now=1500;bus.frameAvailable("4");await Promise.resolve();expect(captures).toBe(2)
 bus.unsubscribe("cloud");resolve({data:"b",mimeType:"image/jpeg",monotonicMs:1499});await new Promise(r=>setTimeout(r,0));expect(got.length).toBe(1)
})
test("source-driven old devices and missing notifications retain timer fallback",async()=>{
 const f=fixture();const c=f.subscriber("cloud");c.video!.sourceDriven=true;f.bus.subscribe(c)
 await f.bus.tick();f.advance(500);await f.bus.tick();expect(f.captures()).toBe(2)
 f.advance(500);f.bus.frameAvailable("meta:1:1");await new Promise(r=>setTimeout(r,0));expect(f.captures()).toBe(3)
 f.advance(500);await f.bus.tick();expect(f.captures()).toBe(3)
 f.advance(1500);await f.bus.tick();expect(f.captures()).toBe(4)
})
test("source events preserve capture failure backoff",async()=>{
 let now=1000,captures=0;const errors:unknown[]=[]
 const bus=new PerceptionBus({now:()=>now,microphone(){},error:e=>errors.push(e),capture:async()=>{captures++;throw Error("camera unavailable")}})
 bus.subscribe({id:"cloud",video:{sourceDriven:true,rule:ruleFromFps(2),frame:()=>true}})
 bus.frameAvailable("1");await new Promise(r=>setTimeout(r,0));expect(captures).toBe(1)
 now=1500;bus.frameAvailable("2");await new Promise(r=>setTimeout(r,0));expect(captures).toBe(1)
 now=2000;bus.frameAvailable("3");await new Promise(r=>setTimeout(r,0));expect(captures).toBe(2);expect(errors.length).toBe(2)
})
