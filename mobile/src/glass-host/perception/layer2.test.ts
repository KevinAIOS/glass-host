// Uses the jest-compatible globals so it runs under both `jest` and `bun test`.
import {PerceptionBus, type PerceptionFrame} from "./bus"
import {Layer2Controller, LAYER2_SUBSCRIBER_ID, type Layer2Deps, type Layer2Native} from "./layer2"
import {GlassFrameSource, type GlassFrameDeps} from "./sources"

const flush = async () => {for (let i = 0; i < 20; i++) await Promise.resolve()}
const CONFIG = {version: "v1", enabled: true, fps: 4, explore_rate: 0, conditions: [
  {key: "o/fridge", phrases_en: ["opening the fridge door"], tier: "reminder", shape: "instant", suppress_ms: 10000, interval_ms: 1000, reset_ms: 500, target_per_10min: 7},
]}

test("optional frame diagnostic marks before CLIP and submits the same opaque id", async () => {
  const f = fixture({zs: [4, 4]})
  const marked: string[] = []
  const order: string[] = []
  const stages: Array<[string, string]> = []
  f.deps.traceFrameStage = (id, stage) => {stages.push([id, stage])}
  f.deps.traceFrame = id => {marked.push(id); order.push("mark")}
  const stageFile = f.native.stageFile
  f.native.stageFile = async uri => {order.push("decode"); return stageFile(uri)}
  const score = f.native.score
  f.native.score = async id => {order.push("clip"); return score(id)}
  f.layer2.start(); await flush()
  expect(await f.capture(2000)).toBe(true)
  const submit = f.requests.find(r => r.path.endsWith("/submit"))!
  expect(marked).toHaveLength(1)
  expect(order).toEqual(["mark", "decode", "clip"])
  expect(submit.body).toMatchObject({trace_id: marked[0]})
  expect(stages).toEqual(["guardian_clip_started", "guardian_clip_completed", "guardian_frame_submitted", "guardian_confirmation_received"].map(stage => [marked[0], stage]))
  expect(marked[0]).toMatch(/^[A-Za-z0-9_-]{1,80}$/)
  // An unstaged callback is not a target frame and cannot emit another mark.
  expect(f.layer2.frame({data: "QUJD", mimeType: "image/jpeg", monotonicMs: 2000})).toBe(false)
  expect(marked).toHaveLength(1)
  await f.capture(3000)
  expect(marked).toHaveLength(2)
  expect(marked[0]).not.toBe(marked[1])
})

test("a failed diagnostic callback cannot change scoring or cloud submission", async () => {
  const f = fixture({zs: [4]})
  f.deps.traceFrame = () => {throw new Error("diagnostics unavailable")}
  f.deps.traceFrameStage = () => {throw new Error("stage unavailable")}
  f.layer2.start(); await flush()
  expect(await f.capture(2000)).toBe(true)
  expect(f.calls.scored).toHaveLength(1)
  expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(1)
  expect(f.errors).toEqual([])
})

function fixture(options: {native?: Layer2Native | null; config?: unknown; zs?: number[]; lease?: string | null; maxFps?: number; camera?: boolean} = {}) {
  let time = 1000
  let stageId = 0
  const zs = [...(options.zs ?? [])]
  const calls = {status: 0, setConditions: [] as unknown[], staged: [] as string[], scored: [] as number[]}
  const requests: Array<{path: string; method: string; body?: unknown}> = []
  const logs: string[] = []
  const errors: unknown[] = []
  let config: unknown = options.config ?? CONFIG
  let lease: string | null = options.lease === undefined ? "lease-1" : options.lease
  let verdict: "yes" | "no" = "no"
  let submitFails = false
  const native: Layer2Native = {
    status: async () => {calls.status++; return {available: true, version: "layer2-v1", tiers: {safety: 2.5, reminder: 3.5, chat: 3.25}}},
    setConditions: async c => {calls.setConditions.push(c); return {}},
    stageFile: async uri => {calls.staged.push(uri); return ++stageId},
    score: async id => {calls.scored.push(id); return [{key: "o/fridge", raw: 0.03, z: zs.shift() ?? 0}]},
  }
  const intervals: Array<() => void> = []
  const bus = new PerceptionBus({now: () => time, capture: async () => {throw new Error("unused")}, microphone: () => {}, error: e => errors.push(e)})
  const deps: Layer2Deps = {
    native: options.native === undefined ? native : options.native,
    request: async (path, method, body) => {
      requests.push({path, method, body})
      if (path.includes("/submit")) {
        if (submitFails) throw new Error("offline")
        const keys = ((body as {candidates: Array<{key: string}>}).candidates).map(c => c.key)
        return {results: keys.map(key => ({key, verdict, woke: verdict === "yes"}))}
      }
      if (config instanceof Error) throw config
      return config
    },
    lease: async () => lease ? {lease_id: lease} : null,
    cameraReady: async () => options.camera ?? true,
    bus, maxFps: () => options.maxFps ?? 24,
    now: () => time, epochNow: () => 1_759_500_000_000 + time, random: () => 0.99,
    timers: {setInterval: fn => {intervals.push(fn); return intervals.length}, clearInterval: () => {}},
    log: event => logs.push(event), error: e => errors.push(e),
  }
  const layer2 = new Layer2Controller(deps)
  const frame = (at: number): PerceptionFrame => ({data: "QUJD", mimeType: "image/jpeg", monotonicMs: at})
  /** What GlassFrameSource + bus do for one capture: tap the file, then deliver the frame. */
  const capture = async (at: number) => {
    time = at
    await layer2.tap(`file:///docs/aios-media/assets/${at}.jpg`, at)
    const accepted = layer2.frame(frame(at))
    await flush()
    return accepted
  }
  return {
    layer2, bus, calls, requests, logs, errors, capture, deps, native,
    advance: (ms: number) => {time += ms},
    setConfig: (value: unknown) => {config = value},
    setLease: (value: string | null) => {lease = value},
    setVerdict: (value: "yes" | "no") => {verdict = value},
    failSubmit: (value: boolean) => {submitFails = value},
  }
}

test("fetches the config for the lease, computes conditions once per version and joins the bus at 4 fps", async () => {
  const f = fixture()
  f.layer2.start()
  await flush()
  expect(f.requests[0]).toEqual({path: "/api/v1/phone/perception/layer2?lease_id=lease-1", method: "GET", body: undefined})
  expect(f.calls.setConditions).toEqual([[{key: "o/fridge", phrases_en: ["opening the fridge door"]}]])
  expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(true)
  expect(f.layer2.snapshot().periodMs).toBe(250)
  await f.layer2.poll()
  expect(f.calls.setConditions).toHaveLength(1) // same version: not recomputed
  f.setConfig({...CONFIG, version: "v2"})
  await f.layer2.poll()
  expect(f.calls.setConditions).toHaveLength(2)
})

test("glasses limited to 2 fps sample every 500 ms", async () => {
  const f = fixture({maxFps: 2})
  f.layer2.start()
  await flush()
  expect(f.layer2.snapshot().periodMs).toBe(500)
})

test("a crossing frame is submitted with the image; a yes wakes the condition", async () => {
  const f = fixture({zs: [1, 4, 4, 4]})
  f.layer2.start()
  await flush()
  expect(await f.capture(2000)).toBe(true)
  expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(0)
  f.setVerdict("yes")
  expect(await f.capture(2250)).toBe(true)
  const submits = f.requests.filter(r => r.path.endsWith("/submit"))
  expect(submits).toHaveLength(1)
  expect(submits[0].body).toEqual({lease_id: "lease-1", config_version: "v1", captured_at_ms: 1_759_500_002_250,
    image: "data:image/jpeg;base64,QUJD", candidates: [{key: "o/fridge", z: 4, raw: 0.03, explore: false, p_submit: 1}], blind: []})
  // Awake: still above the line, nothing more is sent.
  await f.capture(3500)
  await f.capture(4500)
  expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(1)
  expect(f.layer2.snapshot().conditions["o/fridge"].awake).toBe(true)
})

test("frames closer than the period are not decoded; frames not staged are refused", async () => {
  const f = fixture()
  f.layer2.start()
  await flush()
  await f.capture(2000)
  await f.capture(2100) // 100 ms later at 4 fps: skipped
  expect(f.calls.staged).toHaveLength(1)
  expect(f.layer2.frame({data: "x", mimeType: "image/jpeg", monotonicMs: 9999})).toBe(false)
})

test("a failed submission frees the condition for the next crossing", async () => {
  const f = fixture({zs: [4, 4]})
  f.layer2.start()
  await flush()
  f.failSubmit(true)
  await f.capture(2000)
  expect(f.errors).toHaveLength(1)
  f.failSubmit(false)
  await f.capture(3000)
  expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(2)
})

test("no lease, a disabled config, no conditions or no camera keep layer 2 off the bus", async () => {
  for (const f of [
    fixture({lease: null}),
    fixture({config: {...CONFIG, enabled: false}}),
    fixture({config: {...CONFIG, conditions: []}}),
    fixture({camera: false}),
  ]) {
    f.layer2.start()
    await flush()
    expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
  }
})

test("losing the lease leaves the bus and forgets state; a new lease refetches", async () => {
  const f = fixture()
  f.layer2.start()
  await flush()
  f.setLease(null)
  await f.layer2.poll()
  expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
  f.setLease("lease-2")
  await f.layer2.poll()
  expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(true)
  expect(f.calls.setConditions).toHaveLength(2)
  f.layer2.stop()
  expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
})

test("without the native ranker or its assets layer 2 turns itself off quietly", async () => {
  const none = fixture({native: null})
  none.layer2.start()
  await flush()
  expect(none.requests).toHaveLength(0)
  expect(none.layer2.snapshot().disabled).toBe("native_missing")

  const missing = fixture({native: {
    status: async () => ({available: false, reason: "LAYER2_ASSETS_MISSING:image.onnx"}),
    setConditions: async () => ({}), stageFile: async () => 1, score: async () => [],
  }})
  missing.layer2.start()
  await flush()
  expect(missing.requests).toHaveLength(0)
  expect(missing.layer2.snapshot().disabled).toBe("LAYER2_ASSETS_MISSING:image.onnx")
  expect(missing.errors).toHaveLength(0)
})

test("a Hub without the endpoint (404) is asked again only after a minute", async () => {
  const f = fixture({config: Object.assign(new Error("Not Found"), {status: 404})})
  f.layer2.start()
  await flush()
  expect(f.requests).toHaveLength(1)
  await f.layer2.poll()
  expect(f.requests).toHaveLength(1)
  f.advance(60_000)
  await f.layer2.poll()
  expect(f.requests).toHaveLength(2)
  expect(f.errors).toHaveLength(0)
})

test("GlassFrameSource taps the capture file before discarding it, with the frame's capture time", async () => {
  const order: string[] = []
  const deps: GlassFrameDeps = {
    now: () => 5000, owner: "o", isMeta: () => false,
    capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "d"}),
    conflict: () => null, warmup: async () => {},
    takePhoto: async () => ({requestId: "r1", photoUrl: "file:///a.jpg", size: 10, frameAgeMs: 30}),
    release: async () => {}, readBase64: async () => {order.push("read"); return "QUJD"},
    discard: async () => {order.push("discard")}, frameDiff: async () => 0.1, resetFrameDiff: () => {},
    id: () => "id", error: () => {},
  }
  const source = new GlassFrameSource(deps)
  source.setWanted(true)
  source.tap = async (url, at) => {order.push(`tap ${url} ${at}`); throw new Error("ignored")}
  const frame = await source.capture()
  expect(order).toEqual(["read", "tap file:///a.jpg 4970", "discard"])
  expect(frame.monotonicMs).toBe(4970)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no})
  return {promise, resolve, reject}
}

function pendingFixture(streamConfirmations = false, shape = "instant") {
  const conditions = Array.from({length: 6}, (_, i) => ({...CONFIG.conditions[0], key: `o/${i}`, shape, interval_ms: streamConfirmations && shape === "state" ? 250 : 1000}))
  const f = fixture({config: {...CONFIG, conditions, stream_confirmations: streamConfirmations}})
  const pending: Array<ReturnType<typeof deferred<unknown>>> = []
  const original = f.deps.request
  const signals: Array<AbortSignal | undefined> = []
  let selected = 0
  f.native.score = async id => {
    f.calls.scored.push(id)
    return conditions.map((c, i) => ({key: c.key, raw: 0.03, z: i === selected ? 4 : 0}))
  }
  f.deps.request = (path, method, body, signal) => {
    if (!path.endsWith("/submit")) return original(path, method, body, signal)
    signals.push(signal)
    f.requests.push({path, method, body})
    const job = deferred<unknown>()
    pending.push(job)
    return job.promise
  }
  return {...f, pending, signals, conditions, select: (index: number) => {selected = index}}
}

test("pending cloud confirmation does not block CLIP or allow the same condition twice", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  await f.capture(2000)
  await f.capture(3250)
  expect(f.calls.scored).toHaveLength(2)
  expect(f.pending).toHaveLength(1)
  f.select(1); await f.capture(3500)
  expect(f.pending).toHaveLength(2)
  // Out-of-order replies merge into current state, preserving both conditions.
  f.pending[1].resolve({results: [{key: "o/1", verdict: "yes"}]}); await flush()
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
  expect(f.layer2.snapshot().conditions["o/1"].awake).toBe(true)
})

test("network delivery is bounded at four with no stale queue; current frames continue scoring", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  for (let i = 0; i < 6; i++) {f.select(i); await f.capture(2000 + 1250 * i)}
  expect(f.pending).toHaveLength(4)
  expect(f.calls.scored).toHaveLength(6)
  f.pending[0].resolve({results: []}); await flush()
  expect(f.pending).toHaveLength(4) // no queued stale image submitted automatically
  await f.capture(9500)
  expect(f.pending).toHaveLength(5)
  expect((f.requests.filter(r => r.path.endsWith("/submit"))[4].body as {captured_at_ms: number}).captured_at_ms).toBe(1_759_500_009_500)
})

test("failed confirmation frees only its own condition while another request remains pending", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.select(1); await f.capture(2250)
  f.pending[0].reject(new Error("offline")); await flush()
  expect(f.errors).toHaveLength(1)
  f.select(0); await f.capture(3250)
  expect(f.pending).toHaveLength(3)
  f.select(1); await f.capture(3500)
  expect(f.pending).toHaveLength(3)
})

test("previous config replies cannot wake or clear a newer pending request", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.setConfig({...CONFIG, version: "v2", conditions: f.conditions})
  await f.layer2.poll()
  await f.capture(3250)
  expect(f.pending).toHaveLength(2)
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(false)
  await f.capture(4500)
  expect(f.pending).toHaveLength(2)
  f.pending[1].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
})

test("stop ignores late success and failure without changing state or metrics", async () => {
  for (const failure of [false, true]) {
    const f = pendingFixture()
    f.layer2.start(); await flush()
    await f.capture(2000)
    f.layer2.stop()
    const snapshot = f.layer2.snapshot()
    if (failure) f.pending[0].reject(new Error("late offline"))
    else f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]})
    await flush()
    expect(f.layer2.snapshot()).toEqual(snapshot)
    expect(f.errors).toHaveLength(0)
  }
})

test("temporary camera loss invalidates a pending reply and can resubmit after reactivation", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.deps.cameraReady = async () => false
  await f.layer2.poll()
  const snapshot = f.layer2.snapshot()
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot()).toEqual(snapshot)
  f.deps.cameraReady = async () => true
  await f.layer2.poll()
  await f.capture(3250)
  expect(f.pending).toHaveLength(2)
})

test("a native score finishing after deactivation cannot submit into the next activation", async () => {
  const f = pendingFixture()
  const score = deferred<Array<{key: string; raw: number; z: number}>>()
  f.native.score = () => score.promise
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.deps.cameraReady = async () => false
  await f.layer2.poll()
  f.deps.cameraReady = async () => true
  await f.layer2.poll()
  score.resolve([{key: "o/0", raw: 0.03, z: 4}]); await flush()
  expect(f.pending).toHaveLength(0)
  expect(f.layer2.snapshot().scored).toBe(0)
})

test("a staged file finishing after deactivation cannot be scored on reactivation", async () => {
  const f = pendingFixture()
  const stage = deferred<number>()
  f.native.stageFile = () => stage.promise
  f.layer2.start(); await flush()
  const capture = f.capture(2000)
  await flush()
  f.deps.cameraReady = async () => false
  await f.layer2.poll()
  f.deps.cameraReady = async () => true
  await f.layer2.poll()
  stage.resolve(1)
  expect(await capture).toBe(false)
  expect(f.calls.scored).toHaveLength(0)
})

test("stop invalidates condition setup even before the first camera subscription", async () => {
  const f = fixture()
  const setup = deferred<unknown>()
  f.native.setConditions = () => setup.promise
  f.layer2.start(); await flush()
  f.layer2.stop()
  const snapshot = f.layer2.snapshot()
  setup.resolve({}); await flush()
  expect(f.layer2.snapshot()).toEqual(snapshot)
  expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
})

test("streaming state confirmation uses two independent frames and pending yes does not suppress", async () => {
  const f = pendingFixture(true, "state")
  f.layer2.start(); await flush()
  await f.capture(2000); await f.capture(2250); await f.capture(2500)
  expect(f.pending).toHaveLength(2)
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes", pending_confirmation: true}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(false)
  await f.capture(2750)
  expect(f.pending).toHaveLength(3)
  f.pending[2].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
  f.pending[1].resolve({results: [{key: "o/0", verdict: "yes", pending_confirmation: true}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
  await f.capture(3000)
  expect(f.pending).toHaveLength(3)
})

test("instant and old Hub state keep one request in flight", async () => {
  for (const [enabled, shape] of [[true, "instant"], [false, "state"]] as const) {
    const f = pendingFixture(enabled, shape)
    f.layer2.start(); await flush()
    await f.capture(2000); await f.capture(3250)
    expect(f.pending).toHaveLength(1)
    f.pending[0].resolve({results: [{key: "o/0", verdict: "yes", woke: false}]}); await flush()
    expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
  }
})

test("one state request failing does not release both in-flight slots", async () => {
  const f = pendingFixture(true, "state")
  f.layer2.start(); await flush()
  await f.capture(2000); await f.capture(2250)
  f.pending[0].reject(new Error("offline")); await flush()
  await f.capture(2500); await f.capture(2750)
  expect(f.pending).toHaveLength(3)
})

test("state concurrency retains the global four-request limit", async () => {
  const f = pendingFixture(true, "state")
  f.layer2.start(); await flush()
  await f.capture(2000); await f.capture(2250)
  f.select(1); await f.capture(2500); await f.capture(2750)
  f.select(2); await f.capture(3000)
  expect(f.pending).toHaveLength(4)
  expect(f.calls.scored).toHaveLength(5)
})

test("old state-generation replies cannot release either slot of the new generation", async () => {
  const f = pendingFixture(true, "state")
  f.layer2.start(); await flush()
  await f.capture(2000); await f.capture(2250)
  f.setConfig({...CONFIG, version: "v2", stream_confirmations: true,
    conditions: f.conditions})
  await f.layer2.poll()
  await f.capture(2500); await f.capture(2750)
  expect(f.pending).toHaveLength(4)
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]})
  f.pending[1].reject(new Error("old failure")); await flush()
  await f.capture(3000)
  expect(f.pending).toHaveLength(4)
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(false)
  expect(f.errors).toHaveLength(0)
  f.pending[2].resolve({results: [{key: "o/0", verdict: "yes", pending_confirmation: true}]}); await flush()
  await f.capture(3250)
  expect(f.pending).toHaveLength(5)
})

test("device timing is opt-in and records stage boundaries without image contents", async () => {
  const previous = process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING
  try {
    process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING = "1"
    const f = pendingFixture(true, "state")
    const events: Array<Record<string, unknown>> = []
    f.deps.log = (name, detail) => {if (name === "AIOS_GUARDIAN_DEVICE_TIMING") events.push(detail!)}
    f.layer2.start(); await flush(); await f.capture(2000)
    expect(events.map(e => e.phase)).toEqual(["clip_start", "clip_end", "submit_start"])
    f.pending[0].resolve({results: [{key: "o/0", verdict: "yes", pending_confirmation: true}]}); await flush()
    expect(events.map(e => e.phase)).toEqual(["clip_start", "clip_end", "submit_start", "submit_reply"])
    expect(events.every(e => e.epoch_ms === 1_759_500_002_000 && e.captured_at_ms === 1_759_500_002_000)).toBe(true)
    expect(JSON.stringify(events)).not.toContain("QUJD")
    expect(JSON.stringify(events)).not.toContain("data:image")
    process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING = "0"
    await f.capture(2500)
    expect(events).toHaveLength(4)
  } finally {
    if (previous === undefined) delete process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING
    else process.env.EXPO_PUBLIC_AIOS_GUARDIAN_DEVICE_TIMING = previous
  }
})


test("re-arming the same condition clears the prior wake suppression before its first frame", async () => {
  const f = pendingFixture(true, "state")
  const setRound = (revision: string) => f.setConfig({...CONFIG, version: revision, stream_confirmations: true,
    conditions: f.conditions.map(c => ({...c, revision}))})
  setRound("round-1")
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(true)
  setRound("round-2"); await f.layer2.poll()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(false)
  await f.capture(2250)
  expect(f.pending).toHaveLength(2)
})

test("old requests are cancelled and cannot occupy or release the new generation's slots", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  for (let i = 0; i < 4; i++) {f.select(i); await f.capture(2000 + i * 1250)}
  expect(f.pending).toHaveLength(4)
  f.setConfig({...CONFIG, version: "rearmed", conditions: f.conditions.map(c => ({...c, revision: "2"}))})
  await f.layer2.poll()
  expect(f.signals.slice(0, 4).every(signal => signal?.aborted)).toBe(true)
  // Even a transport which hasn't settled cancellation cannot block new work.
  for (let i = 0; i < 4; i++) {f.select(i); await f.capture(7000 + i * 1250)}
  expect(f.pending).toHaveLength(8)
  f.pending[0].resolve({results: [{key: "o/0", verdict: "yes"}]}); await flush()
  f.pending[1].reject(new Error("old request")); await flush()
  expect(f.layer2.snapshot().conditions["o/0"].awake).toBe(false)
  f.select(4); await f.capture(12000)
  expect(f.pending).toHaveLength(8)
  f.pending[4].resolve({results: []}); await flush()
  await f.capture(13250)
  expect(f.pending).toHaveLength(9)
})

test("stopping aborts submission signals without waiting for network timeout", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  await f.capture(2000)
  f.layer2.stop()
  expect(f.signals[0]?.aborted).toBe(true)
})


test("frames cannot use old configuration while native conditions are being replaced", async () => {
  const f = pendingFixture()
  f.layer2.start(); await flush()
  const setup = deferred<unknown>()
  f.native.setConditions = () => setup.promise
  f.setConfig({...CONFIG, version: "new", conditions: f.conditions.map(c => ({...c, revision: "new"}))})
  const configuring = f.layer2.poll(); await flush()
  expect(await f.capture(2000)).toBe(false)
  expect(f.pending).toHaveLength(0)
  setup.resolve({}); await configuring
  await f.capture(2250)
  expect(f.pending).toHaveLength(1)
  expect((f.requests.find(r => r.path.endsWith("/submit"))?.body as {config_version: string}).config_version).toBe("new")
})

for (const phase of ["status", "setConditions", "stageFile", "score"] as const) {
  test(`stopAndDrain waits for ${phase} and suppresses its late observation`, async () => {
    const f = fixture({zs: [4]})
    const pending = deferred<any>()
    if (phase === "status" || phase === "setConditions") f.native[phase] = () => pending.promise
    f.layer2.start(); await flush()
    if (phase === "stageFile") {
      f.native.stageFile = () => pending.promise
      void f.layer2.tap("file:///frame.jpg", 2000)
    }
    if (phase === "score") {
      f.native.score = () => pending.promise
      await f.layer2.tap("file:///frame.jpg", 2000)
      expect(f.layer2.frame({data: "QUJD", mimeType: "image/jpeg", monotonicMs: 2000})).toBe(true)
    }
    let drained = false
    const drain = f.layer2.stopAndDrain().then(() => {drained = true})
    await flush()
    expect(drained).toBe(false)
    expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
    pending.resolve(phase === "status" ? {available: true, tiers: {safety: 2.5, reminder: 3.5, chat: 3.25}}
      : phase === "score" ? [{key: "o/fridge", raw: .03, z: 4}] : phase === "stageFile" ? 1 : {})
    await drain; await flush()
    expect(drained).toBe(true)
    expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(0)
    expect(f.bus.has(LAYER2_SUBSCRIBER_ID)).toBe(false)
  })
}

test("stopped config request cannot install native conditions after a restart", async () => {
  const f = fixture(), old = deferred<unknown>()
  let requests = 0, oldSignal: AbortSignal | undefined
  f.deps.request = async (_path, _method, _body, signal) => {
    if (++requests === 1) {oldSignal = signal; return old.promise}
    return {...CONFIG, version: "new", conditions: [{...CONFIG.conditions[0], key: "new-key"}]}
  }
  f.layer2.start(); await flush()
  await f.layer2.stopAndDrain()
  expect(oldSignal?.aborted).toBe(true)
  f.layer2.start(); await flush()
  old.resolve(CONFIG); await flush()
  expect(f.calls.setConditions).toEqual([[{key: "new-key", phrases_en: CONFIG.conditions[0].phrases_en}]])
  expect(f.layer2.snapshot().version).toBe("new")
})

test("updating conditions waits for old native score, never submits its obsolete result", async () => {
  const f = fixture(), scoring = deferred<Array<{key: string; raw: number; z: number}>>()
  f.layer2.start(); await flush()
  f.native.score = () => scoring.promise
  await f.layer2.tap("file:///frame.jpg", 2000)
  f.layer2.frame({data: "QUJD", mimeType: "image/jpeg", monotonicMs: 2000})
  f.setConfig({...CONFIG, version: "v2"})
  const update = f.layer2.poll(); await flush()
  expect(f.calls.setConditions).toHaveLength(1)
  scoring.resolve([{key: "o/fridge", raw: .03, z: 4}]); await update; await flush()
  expect(f.calls.setConditions).toHaveLength(2)
  expect(f.requests.filter(r => r.path.endsWith("/submit"))).toHaveLength(0)
})
