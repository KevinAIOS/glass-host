import {expect, test} from "bun:test"
import type {PerceptionFrame} from "./bus"
import {FixtureFrameSource, GlassFrameSource, HFP_WAIT_MS, STREAM_RESTART_GAP_MS, TINY_JPEG_BASE64, type GlassFrameDeps} from "./sources"
import {AvCoordination} from "./av-coordination"

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => {resolve = done})
  return {promise, resolve}
}

test("a usable frame is delivered before temporary-file cleanup; the next capture waits and close drains it", async () => {
  const gate = deferred(), started = deferred()
  const d = deps({discard: async id => {d.log.push(`discard:${id}`); started.resolve(); await gate.promise}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  let delivered = false, nextDelivered = false, closed = false
  const first = source.capture().then(frame => {delivered = true; return frame})
  await started.promise
  try {
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(delivered).toBe(true)
    const second = source.capture().then(() => {nextDelivered = true}).catch(() => {})
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(d.log.filter(value => value.startsWith("photo"))).toHaveLength(1)
    const closing = source.close().then(() => {closed = true})
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(d.log).toContain("release:aios.perception.bus")
    expect(closed).toBe(false)
    gate.resolve()
    await Promise.all([first, second, closing])
    expect(nextDelivered).toBe(false)
    expect(closed).toBe(true)
  } finally {gate.resolve(); await first}
})

test("temporary cleanup failures are reported and retried once under the actual request owner", async () => {
  const attempts: string[] = []
  const d = deps({takePhoto: async () => ({requestId: "actual-asset", photoUrl: "file:///a.jpg", size: 100, frameAgeMs: 40, deviceId: "meta-1"}),
    discard: async (id, owner) => {attempts.push(`${owner}:${id}`); if (attempts.length === 1) throw new Error("DELETE_FAILED")}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  expect((await source.capture()).data).toBe(TINY_JPEG_BASE64)
  await source.close()
  expect(attempts).toEqual(["aios.perception.bus:actual-asset", "aios.perception.bus:actual-asset"])
  expect(d.log).toContain("error:DELETE_FAILED")
})

test("close releases Native immediately but waits for an in-flight file read and its cleanup", async () => {
  const reading = deferred(), read = deferred(), deleting = deferred(), deleted = deferred()
  const d = deps({readBase64: async () => {reading.resolve(); await read.promise; return TINY_JPEG_BASE64},
    discard: async () => {deleting.resolve(); await deleted.promise}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  const captured = source.capture().catch(error => error as Error)
  await reading.promise
  let closed = false
  const closing = source.close().then(() => {closed = true})
  try {
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(d.log).toContain("release:aios.perception.bus")
    expect(closed).toBe(false)
    read.resolve(); await deleting.promise
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(closed).toBe(false)
    deleted.resolve(); await closing
    expect((await captured as Error).message).toBe("OPERATION_CANCELLED")
  } finally {read.resolve(); deleted.resolve(); await Promise.all([captured, closing])}
})

function deps(overrides: Partial<GlassFrameDeps> = {}) {
  const log: string[] = []
  let time = 1000
  let n = 0
  const value: GlassFrameDeps = {
    now: () => time, owner: "aios.perception.bus", isMeta: () => true,
    capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: false, deviceId: "meta-1"}),
    conflict: () => null,
    warmup: async (owner, ms) => {log.push(`warmup:${owner}:${ms}`)},
    takePhoto: async (owner, id) => {log.push(`photo:${owner}:${id}`); return {requestId: id, photoUrl: `file:///tmp/${id}.jpg`, size: 1234, width: 504, height: 896, frameAgeMs: 40, deviceId: "meta-1"}},
    release: async owner => {log.push(`release:${owner}`)},
    readBase64: async () => TINY_JPEG_BASE64,
    discard: async id => {log.push(`discard:${id}`)},
    frameDiff: async () => 0.3,
    resetFrameDiff: () => log.push("reset-diff"),
    id: () => `id-${++n}`,
    error: error => log.push(`error:${(error as Error).message}`),
    ...overrides,
  }
  return {deps: value, log, setTime: (v: number) => {time = v}}
}

test("a held Meta session warms up once, snapshots per frame, discards each file and releases when unwanted", async () => {
  const d = deps()
  const source = new GlassFrameSource(d.deps)
  await expect(source.capture()).rejects.toThrow("VIDEO_NOT_WANTED")
  source.setWanted(true)
  const frame = await source.capture()
  expect(frame).toMatchObject({mimeType: "image/jpeg", monotonicMs: 960, captureLowerBoundMs: 960, deviceId: "meta-1", frameDiff: 0.3, width: 504, height: 896})
  expect(frame.data).toBe(TINY_JPEG_BASE64)
  d.setTime(1500); await source.capture()
  expect(d.log).toEqual(["warmup:aios.perception.bus:60000", "photo:aios.perception.bus:id-1", "discard:id-1", "photo:aios.perception.bus:id-2", "discard:id-2"])
  d.setTime(30_000); await source.capture()
  expect(d.log.filter(l => l.startsWith("warmup"))).toHaveLength(2)
  source.setWanted(false)
  await Promise.resolve()
  expect(d.log.slice(-2)).toEqual(["reset-diff", "release:aios.perception.bus"])
  expect(source.isHeld()).toBe(false)
})

test("continuous video refuses to start when the glasses cannot look and listen at once and the microphone is busy", async () => {
  const d = deps({conflict: () => "其他应用正在使用眼镜麦克风，请先在手机中停止该收音。"})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("其他应用正在使用眼镜麦克风")
  expect(d.log).toEqual([])
  const simultaneous = deps({conflict: () => "busy", capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"}), isMeta: () => false})
  const other = new GlassFrameSource(simultaneous.deps)
  other.setWanted(true)
  await other.capture()
  expect(simultaneous.log.filter(l => l.startsWith("warmup"))).toHaveLength(0)
})

test("continuous capture records why it cannot start and resumes the existing demand when glasses reconnect", async () => {
  const caps = {connected: false, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"}
  const blocked: Array<Record<string, unknown>> = []
  const d = deps({capabilities: async () => ({...caps}), log: (event, detail) => {
    if (event === "AIOS_FRAME_SOURCE_BLOCKED") blocked.push(detail)
  }})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("眼镜相机未连接或未授权。")
  expect(blocked).toHaveLength(1)
  expect(blocked[0]).toMatchObject({caller: "aios.perception.bus", requestId: "id-1", reason: "device_disconnected", connected: false, camera: true})
  expect(d.log).toEqual([])
  caps.connected = true
  await source.capture()
  await source.capture()
  expect(d.log.filter(value => value.startsWith("warmup"))).toHaveLength(1)
  expect(d.log.filter(value => value.startsWith("photo"))).toHaveLength(2)
  source.setWanted(false)
  await expect(source.capture()).rejects.toThrow("VIDEO_NOT_WANTED")
  expect(d.log.filter(value => value.startsWith("photo"))).toHaveLength(2)
})

test("continuous capture distinguishes camera denial from a device audio/video conflict", async () => {
  const caps = {connected: true, camera: false, simultaneousAudioVideo: false, deviceId: "meta-1"}
  const blocked: Array<Record<string, unknown>> = []
  const d = deps({capabilities: async () => ({...caps}), conflict: () => "microphone busy", log: (event, detail) => {
    if (event === "AIOS_FRAME_SOURCE_BLOCKED") blocked.push(detail)
  }})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("眼镜相机未连接或未授权。")
  caps.camera = true
  await expect(source.capture()).rejects.toThrow("microphone busy")
  expect(blocked.map(value => value.reason)).toEqual(["camera_unavailable", "audio_video_conflict"])
  expect(blocked[1]).toMatchObject({simultaneousAudioVideo: false, conflict: "microphone busy"})
  expect(d.log).toEqual([])
})

test("a look-only source uses the existing one-shot snapshot, then a guardian holds the same source continuously", async () => {
  const d = deps({capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"})})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true, false)
  await source.capture()
  // Native snapshot without warmup retains its existing oneShot/keepWarmOrClose behaviour.
  expect(d.log.filter(value => value.startsWith("warmup"))).toHaveLength(0)
  expect(d.log.filter(value => value.startsWith("photo"))).toHaveLength(1)
  source.setWanted(true, true)
  await source.capture()
  await source.capture()
  expect(d.log.filter(value => value.startsWith("warmup"))).toHaveLength(1)
  source.setWanted(false, false)
  await Promise.resolve()
  expect(d.log.filter(value => value.startsWith("release"))).toEqual(["release:aios.perception.bus"])
  await expect(source.capture()).rejects.toThrow("VIDEO_NOT_WANTED")
})

test("a look-only source delivers its current image without continuous diff or layer2 processing", async () => {
  const analyzed: string[] = []
  const d = deps({frameDiff: async () => {analyzed.push("diff"); throw new Error("CONTINUOUS_DIFF_BLOCKED")}})
  const source = new GlassFrameSource(d.deps)
  source.tap = async () => {analyzed.push("layer2"); throw new Error("CONTINUOUS_LAYER2_BLOCKED")}
  source.setWanted(true, false)
  try {
    expect(await source.capture()).toMatchObject({data: TINY_JPEG_BASE64, captureLowerBoundMs: 960})
    expect(analyzed).toEqual([])
  } finally {await source.close()}
})

test("continuous subscribers retain diff and layer2 processing on the same source", async () => {
  const analyzed: string[] = []
  const d = deps({frameDiff: async () => {analyzed.push("diff"); return 0.7}})
  const source = new GlassFrameSource(d.deps)
  source.tap = async () => {analyzed.push("layer2")}
  source.setWanted(true, true)
  try {
    expect(await source.capture()).toMatchObject({data: TINY_JPEG_BASE64, frameDiff: 0.7})
    expect(analyzed).toEqual(["diff", "layer2"])
  } finally {await source.close()}
})

test("JPEG readiness preserves one capture and its file until diff and layer2 both finish", async () => {
  const diff = deferred(), stage = deferred(), ready = deferred(), staging = deferred()
  const d = deps({frameDiff: async () => {await diff.promise; return 0.7}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  source.tap = async () => {staging.resolve(); await stage.promise}
  let raw: PerceptionFrame | undefined, complete = false
  const capture = source.capture(frame => {raw = frame; ready.resolve()}).then(frame => {complete = true; return frame})
  try {
    await ready.promise
    expect(raw).toMatchObject({data: TINY_JPEG_BASE64, monotonicMs: 960, captureLowerBoundMs: 960, deviceId: "meta-1"})
    expect(raw?.frameDiff).toBeUndefined(); expect(complete).toBe(false)
    expect(d.log.filter(value => value.startsWith("discard"))).toEqual([])
    d.setTime(2500); diff.resolve(); await staging.promise
    expect(complete).toBe(false)
    expect(d.log.filter(value => value.startsWith("discard"))).toEqual([])
    stage.resolve()
    expect(await capture).toMatchObject({data: raw!.data, frameDiff: 0.7, monotonicMs: 960, captureLowerBoundMs: 960})
    expect(raw?.frameDiff).toBeUndefined()
    expect(d.log.filter(value => value.startsWith("photo"))).toHaveLength(1)
    expect(d.log.filter(value => value.startsWith("discard"))).toEqual(["discard:id-1"])
  } finally {diff.resolve(); stage.resolve(); await capture; await source.close()}
})

test.each(["read", "diff"] as const)("%s failure discards the same asset and never returns a partial full frame", async phase => {
  const raw: PerceptionFrame[] = []
  const d = deps(phase === "read" ? {readBase64: async () => {throw Error("READ_FAILED")}} :
    {frameDiff: async () => {throw Error("DIFF_FAILED")}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  await expect(source.capture(frame => {raw.push(frame)})).rejects.toThrow(phase === "read" ? "READ_FAILED" : "DIFF_FAILED")
  await source.close()
  expect(raw).toHaveLength(phase === "read" ? 0 : 1)
  expect(d.log.filter(value => value.startsWith("discard"))).toEqual(["discard:id-1"])
})

test.each(["read", "diff"] as const)("cancellation during %s refuses late JPEG/full delivery and defers cleanup until the phase settles", async phase => {
  const blocked = deferred(), entered = deferred(), raw: PerceptionFrame[] = []
  const d = deps(phase === "read" ? {readBase64: async () => {entered.resolve(); await blocked.promise; return TINY_JPEG_BASE64}} :
    {frameDiff: async () => {entered.resolve(); await blocked.promise; return 0.7}})
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  const capture = source.capture(frame => {raw.push(frame)}).catch(error => error as Error)
  await entered.promise
  source.setWanted(false); source.setWanted(true)
  expect(d.log.filter(value => value.startsWith("discard"))).toEqual([])
  blocked.resolve()
  expect(await capture).toMatchObject({message: "OPERATION_CANCELLED"})
  await source.close()
  expect(raw).toHaveLength(phase === "read" ? 0 : 1)
  expect(d.log.filter(value => value.startsWith("discard"))).toEqual(["discard:id-1"])
})

test("cancelled cold demand cannot start a camera after a deferred capability probe or a stop/start", async () => {
  let allow!: (caps: Awaited<ReturnType<GlassFrameDeps["capabilities"]>>) => void
  const d = deps({capabilities: () => new Promise(resolve => {allow = resolve})})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true, false)
  const capture = source.capture()
  source.setWanted(false, false)
  source.setWanted(true, false)
  allow({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"})
  await expect(capture).rejects.toThrow("OPERATION_CANCELLED")
  expect(d.log.filter(value => value.startsWith("photo") || value.startsWith("warmup"))).toEqual([])
})

test("cancelled cold demand cannot start a camera after the HFP route wait", async () => {
  let resume!: () => void
  const d = deps({capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"}),
    hfp: () => ({wanted: true, ready: false}), sleep: () => new Promise(resolve => {resume = resolve})})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true, false)
  const capture = source.capture()
  while (!resume) await Promise.resolve()
  source.setWanted(false, false)
  // The old code otherwise waits again; make HFP ready after cancellation.
  d.deps.hfp = () => ({wanted: true, ready: true})
  resume()
  await expect(capture).rejects.toThrow("OPERATION_CANCELLED")
  expect(d.log.filter(value => value.startsWith("photo") || value.startsWith("warmup"))).toEqual([])
})

test("capture cancellation crosses a pending warmup and prevents a later photo", async () => {
  let resume!: () => void
  let warmSignal: AbortSignal | undefined
  const d = deps({warmup: async (_owner, _duration, signal) => {warmSignal = signal; await new Promise<void>(resolve => {resume = resolve})}})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true)
  const capture = source.capture()
  while (!resume) await Promise.resolve()
  source.setWanted(false)
  resume()
  await expect(capture).rejects.toThrow("OPERATION_CANCELLED")
  expect(warmSignal?.aborted).toBe(true)
  expect(d.log.filter(value => value.startsWith("photo"))).toEqual([])
})

/** Meta seeing and hearing at once: an HFP route that becomes ready when the test says so. */
function ordered(options: {wanted?: boolean; ready?: boolean} = {}) {
  const hfp = {wanted: options.wanted ?? true, ready: options.ready ?? false}
  const steps: string[] = []
  const av = new AvCoordination((step, detail) => steps.push(`${step}${detail.reason ? `:${detail.reason}` : ""}`))
  const d = deps({
    capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"}),
    conflict: () => "其他应用正在使用眼镜麦克风，请先在手机中停止该收音。",
    hfp: () => ({...hfp}), av,
  })
  let time = 1000
  d.deps.now = () => time
  d.setTime = (v: number) => {time = v}
  const onSleep: Array<() => void> = []
  d.deps.sleep = async ms => {time += ms; onSleep.shift()?.()}
  d.deps.warmup = async (owner, ms) => {d.log.push(`warmup:${owner}:${ms}:hfp=${hfp.ready}`)}
  return {...d, hfp, steps, av, onSleep}
}

test("seeing while the resident assistant listens no longer drops a track: HFP is ready first, then the stream starts", async () => {
  const o = ordered({ready: false})
  o.onSleep.push(() => {}, () => {o.hfp.ready = true})
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  const frame = await source.capture()
  expect(frame.data).toBe(TINY_JPEG_BASE64)
  // The conflict (microphone in use) is not consulted: the camera starts after HFP instead of refusing.
  expect(o.log[0]).toBe("warmup:aios.perception.bus:60000:hfp=true")
  expect(o.steps).toEqual(["hfp_ready", "stream_start", "ordered_start_ok"])
  // A warm stream that started after HFP is left alone.
  await source.capture()
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(1)
})

test("a stream already running when HFP is wanted later is restarted in order: stop stream, HFP ready, start stream", async () => {
  const o = ordered({wanted: false})
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  await source.capture()
  expect(o.log[0]).toBe("warmup:aios.perception.bus:60000:hfp=false")
  o.hfp.wanted = true
  o.onSleep.push(() => {o.hfp.ready = true})
  await source.capture()
  const order = o.log.filter(l => !l.startsWith("photo") && !l.startsWith("discard"))
  expect(order).toEqual(["warmup:aios.perception.bus:60000:hfp=false", "reset-diff", "release:aios.perception.bus", "warmup:aios.perception.bus:60000:hfp=true"])
  expect(o.steps).toEqual(["stream_start", "stream_restart:hfp_wanted_after_stream", "hfp_ready", "stream_start", "ordered_start_ok"])
})

test("HFP readiness waits preserve restart bounds without downgrading simultaneous audio/video", async () => {
  const o = ordered({ready: false})
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  // A route that is not ready yet does not establish an audio/video incompatibility.
  await source.capture()
  expect(o.steps.slice(0, 1)).toEqual(["hfp_wait_expired"])
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(1)
  // Within the restart gap the running stream is not touched again.
  await source.capture()
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(1)
  o.setTime(1000 + HFP_WAIT_MS + STREAM_RESTART_GAP_MS + 1)
  await source.capture()
  expect(o.steps).toContain("stream_restart:hfp_wanted_after_stream")
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(2)
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed"))).toEqual([])
  await source.capture()
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(2)
  o.hfp.ready = true
  o.setTime(1000 + 2 * HFP_WAIT_MS + 2 * STREAM_RESTART_GAP_MS + 2)
  await source.capture()
  expect(o.log.filter(l => l.startsWith("warmup"))).toHaveLength(3)
  expect(o.steps.at(-1)).toBe("ordered_start_ok")
  await source.close()
})

test("two unavailable starts before HFP is ready do not lock out frames when the glasses become ready", async () => {
  const o = ordered({ready: false})
  o.deps.warmup = async () => {throw new Error("CAMERA_SESSION_STOPPED")}
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  // Native reports device-unavailable startup as this generic session error while HFP is absent.
  await expect(source.capture()).rejects.toThrow("CAMERA_SESSION_STOPPED")
  await expect(source.capture()).rejects.toThrow("CAMERA_SESSION_STOPPED")
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed"))).toEqual([])
  expect(o.steps.filter(s => s === "hfp_wait_expired")).toHaveLength(2)
  o.hfp.ready = true
  o.deps.warmup = async () => {o.log.push("warmup:recovered")}
  for (const at of [10_000, 13_000, 16_000, 19_000]) {
    o.setTime(at)
    expect((await source.capture()).data).toBe(TINY_JPEG_BASE64)
  }
  expect(o.log.filter(s => s.startsWith("photo:"))).toHaveLength(4)
  expect(o.log.filter(s => s === "warmup:recovered")).toHaveLength(1)
  await source.close()
})

test("a stream that fails to start with HFP ready is recorded only as a camera failure", async () => {
  const o = ordered({ready: true})
  o.deps.warmup = async () => {throw new Error("CAMERA_SESSION_STOPPED")}
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("CAMERA_SESSION_STOPPED")
  await expect(source.capture()).rejects.toThrow("CAMERA_SESSION_STOPPED")
  expect(o.steps.filter(s => s === "camera_start_failed")).toHaveLength(2)
  await expect(source.capture()).rejects.toThrow("CAMERA_SESSION_STOPPED")
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed") || s.startsWith("fallback"))).toEqual([])
  await source.close()
})

test("losing HFP after ordered stream starts reports the route loss without downgrading audio/video", async () => {
  const o = ordered({ready: true})
  o.deps.warmup = async () => {o.hfp.ready = false}
  const source = new GlassFrameSource(o.deps)
  for (let attempt = 0; attempt < 2; attempt++) {
    o.hfp.ready = true
    source.setWanted(true)
    await source.capture()
    await source.close()
  }
  expect(o.steps.filter(s => s === "hfp_lost_after_stream")).toHaveLength(2)
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed") || s.startsWith("fallback"))).toEqual([])
})

test("cancelling an ordered warmup with HFP ready is not reported as a camera startup failure", async () => {
  const o = ordered({ready: true})
  const source = new GlassFrameSource(o.deps)
  o.deps.warmup = async () => {source.setWanted(false)}
  for (let attempt = 0; attempt < 2; attempt++) {
    source.setWanted(true)
    await expect(source.capture()).rejects.toThrow("OPERATION_CANCELLED")
  }
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed"))).toEqual([])
  expect(o.steps.filter(s => s === "camera_start_failed")).toEqual([])
  await source.close()
})

test("a camera held by another capture (a one-shot look) is not a seeing-while-hearing failure", async () => {
  const o = ordered({ready: true})
  o.deps.warmup = async () => {throw new Error("CAMERA_BUSY")}
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("CAMERA_BUSY")
  await expect(source.capture()).rejects.toThrow("CAMERA_BUSY")
  expect(o.steps.filter(s => s.startsWith("ordered_start_failed"))).toEqual([])
})

test("ordinary camera startup failures keep their real error and cannot disable seeing while hearing", async () => {
  const o = ordered({ready: true})
  const cameraError = new Error("CAMERA_SESSION_STOPPED")
  o.deps.warmup = async () => {throw cameraError}
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toBe(cameraError)
  await expect(source.capture()).rejects.toBe(cameraError)
  expect(o.steps.filter(step => step.startsWith("fallback"))).toEqual([])
  o.deps.warmup = async () => {o.log.push("warmup:recovered")}
  expect((await source.capture()).data).toBe(TINY_JPEG_BASE64)
  expect(o.hfp.ready).toBe(true)
  await source.close()
})

test("HFP loss after a correctly ordered start never turns camera ordering into microphone recovery", async () => {
  const o = ordered({ready: true})
  o.deps.warmup = async () => {o.log.push("warmup:started"); o.hfp.ready = false}
  const source = new GlassFrameSource(o.deps)
  source.setWanted(true)
  await source.capture()
  // Its original microphone owner recovers the route; the camera was already
  // started in the right order and must not be stopped to recover that route.
  o.hfp.ready = true
  o.setTime(1000 + STREAM_RESTART_GAP_MS + 1)
  await source.capture()
  expect(o.steps).toContain("hfp_lost_after_stream")
  expect(o.steps.filter(step => step.startsWith("stream_restart") || step.startsWith("fallback"))).toEqual([])
  expect(o.log.filter(entry => entry.startsWith("release:"))).toEqual([])
  await source.close()
})

test("oversized or foreign captures are discarded and rejected", async () => {
  const big = deps({takePhoto: async (_o, id) => ({requestId: id, photoUrl: "file:///big.jpg", size: 6_000_000})})
  const source = new GlassFrameSource(big.deps)
  source.setWanted(true)
  await expect(source.capture()).rejects.toThrow("INVALID_CAPTURE")
  expect(big.log).toContain("discard:id-1")
  const foreign = deps({takePhoto: async (_o, id) => ({requestId: id, photoUrl: "file:///f.jpg", size: 10, deviceId: "another"})})
  const other = new GlassFrameSource(foreign.deps)
  other.setWanted(true)
  await expect(other.capture()).rejects.toThrow("GLASSES_IDENTITY_CHANGED")
  const disconnected = deps({capabilities: async () => ({connected: false, camera: true, simultaneousAudioVideo: false, deviceId: "x"})})
  const third = new GlassFrameSource(disconnected.deps)
  third.setWanted(true)
  await expect(third.capture()).rejects.toThrow("眼镜相机未连接或未授权。")
})

test("the fixture source wraps around and alternates frame differences", async () => {
  let time = 5
  const source = new FixtureFrameSource([{data: "a", width: 2, height: 2}, {data: "b", frameDiff: 0.9}], () => time)
  source.setWanted(true)
  expect(await source.capture()).toEqual({data: "a", mimeType: "image/jpeg", monotonicMs: 5, frameDiff: 0.6, width: 2, height: 2})
  time = 6
  expect(await source.capture()).toEqual({data: "b", mimeType: "image/jpeg", monotonicMs: 6, frameDiff: 0.9})
  expect((await source.capture()).data).toBe("a")
  expect(source.captures).toBe(3)
})

test("fresh native provenance starts after MediaStore queueing and stays unchanged during later file work", async () => {
  let time = 1000
  const phases: Array<{phase: unknown; ms: unknown}> = []
  const d = deps({
    now: () => time,
    takePhoto: async () => {time = 19203; return {requestId: "native", photoUrl: "file:///tmp/native.jpg", size: 100,
      frameAgeMs: 0, captureLowerBoundMs: 19200, deviceId: "meta-1"}},
    readBase64: async () => {time += 1200; return TINY_JPEG_BASE64},
    frameDiff: async () => 0,
    log: (_event, detail) => {phases.push({phase: detail.phase, ms: detail.ms})},
  })
  const source = new GlassFrameSource(d.deps); source.setWanted(true)
  const frame = await source.capture()
  expect(frame.captureLowerBoundMs).toBe(19200)
  expect(frame.monotonicMs).toBe(19200)
  expect(time - frame.captureLowerBoundMs!).toBe(1203) // remains stale for the look gate.
  expect(phases).toContainEqual({phase: "read_base64", ms: 1200})
  expect(phases.map(value => value.phase)).toEqual(["capabilities", "warmup", "take_photo", "read_base64", "frame_diff", "discard"])
})

test("a new continuous session forwards requested FPS after HFP readiness, and rate changes never restart a live session", async () => {
  const rates: number[] = []
  const d = deps({capabilities: async () => ({connected: true, camera: true, simultaneousAudioVideo: true, deviceId: "meta-1"}),
    hfp: () => ({wanted: true, ready: true}),
    warmup: async (_owner, _ms, _signal, fps) => {rates.push(fps!); d.log.push("rate-warmup")}})
  const source = new GlassFrameSource(d.deps)
  source.setWanted(true, true, 4)
  await source.capture()
  expect(rates).toEqual([4])
  source.setWanted(true, true, 8)
  await source.capture()
  expect(rates).toEqual([4]) // No hidden rate-driven stop/start.
  expect(d.log.filter(item => item.startsWith("release:"))).toHaveLength(0)
  source.setWanted(false)
  await source.close()
  source.setWanted(true)
  await source.capture()
  expect(rates).toEqual([4, 2])
  await source.close()
})
