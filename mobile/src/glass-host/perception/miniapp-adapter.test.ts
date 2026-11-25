import {AudioCaptureClock} from "./audio-capture-clock"
import {expect, test} from "bun:test"
import {PerceptionBus} from "./bus"
import {ContractFailure} from "./contracts"
import {LatestQueue, PERCEPTION_REQUEST, PerceptionMiniappAdapter, type AdapterDeps} from "./miniapp-adapter"
import {FixtureSubscriptionBackend} from "./signals/backend"
import {SignalHub} from "./signals/hub"
import {FixtureFrameSource, TINY_JPEG_BASE64} from "./sources"
import {validateSignalReading, validateSubscriptionEvent} from "./validate"

function harness(options: {trace?: AdapterDeps["trace"];simultaneous?: boolean; battery?: number | null; granted?: Record<string, string[]>; sensorUse?: AdapterDeps["sensorUse"]; programs?: AdapterDeps["programs"]} = {}) {
  let time = 1000
  const granted = options.granted ?? {shop: ["CAMERA", "LOCATION", "MICROPHONE"], quiet: []}
  const frames = new FixtureFrameSource([{data: TINY_JPEG_BASE64, width: 504, height: 896}], () => time)
  const microphone: boolean[] = []
  const bus = new PerceptionBus({now: () => time, capture: () => frames.capture(), microphone: v => microphone.push(v), videoWanted: w => frames.setWanted(w), error: () => {}, floorMs: 40})
  const hub = new SignalHub(() => time)
  const timers: Array<{fn: () => void; at: number}> = []
  const backend = new FixtureSubscriptionBackend(hub, {setTimeout: (fn, ms) => {timers.push({fn, at: time + ms}); return timers.length}, clearTimeout: () => {}}, () => time)
  const forwarded: Array<[string, string, unknown]> = []
  const scheduled: Array<() => void> = []
  let n = 0
  const adapter = new PerceptionMiniappAdapter({
    bus, hub, backend, now: () => time, epochNow: () => 1_790_000_000_000 + time, id: () => `id${++n}`,
    granted: async pkg => granted[pkg] ?? [],
    trace: options.trace, sensorUse: options.sensorUse, programs: options.programs,
    forward: (pkg, stream, data) => forwarded.push([pkg, stream, data]),
    device: () => ({limits: {fps: 24, max_resolution: "540p"}, simultaneousAudioVideo: options.simultaneous ?? false, glassesBattery: options.battery === undefined ? 80 : options.battery}),
    schedule: fn => scheduled.push(fn),
  })
  return {adapter, bus, hub, backend, frames, forwarded, microphone, scheduled, drain: () => {while (scheduled.length) for (const fn of scheduled.splice(0)) fn()}, setTime: (v: number) => {time = v},
    request: (pkg: string, payload: Record<string, unknown>) => adapter.request(pkg, payload)}
}

const failure = async (p: Promise<unknown>) => {try {await p; throw new Error("expected failure")} catch (e) {if (e instanceof ContractFailure) return e.error; throw e}}

test("a video stream is validated, budgeted, subscribed on the bus and delivered as contract chunks", async () => {
  const h = harness()
  const opened = await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video", video: {fps: 2, max_resolution: "720p", keep_latest: 2}}}) as {stream_id: string; video: unknown; adjustments: string[]}
  expect(opened.stream_id.startsWith("str_video_")).toBe(true)
  // miniapp ceiling is 15 fps / 720p now; this device stops at 540p
  expect(opened.video).toEqual({fps: 2, max_resolution: "540p", keep_latest: 2})
  expect(opened.adjustments).toEqual(["resolution limited to 540p by the device"])
  expect(h.bus.snapshot().video).toBe(1)
  await h.bus.tick(); h.drain()
  expect(h.forwarded).toHaveLength(1)
  const [pkg, stream, chunk] = h.forwarded[0]
  expect(pkg).toBe("shop"); expect(stream).toBe(`aios_perception_chunk:${opened.stream_id}`)
  expect(chunk).toEqual({schema_version: "v1alpha", stream_id: opened.stream_id, seq: 1, captured_at: 1_790_000_001_000, source: "video", mime: "image/jpeg", width: 504, height: 896, data_base64: TINY_JPEG_BASE64})
  h.setTime(1500); await h.bus.tick(); h.setTime(2000); await h.bus.tick(); h.setTime(2500); await h.bus.tick(); h.drain()
  expect(h.forwarded).toHaveLength(3) // the 1500 ms frame was dropped: keep_latest 2
  expect(h.forwarded[1][2]).toMatchObject({seq: 2, dropped_before: 1})
  expect(h.forwarded[2][2]).toMatchObject({seq: 3}); expect(h.forwarded[2][2]).not.toHaveProperty("dropped_before")
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_STOP, stream_id: opened.stream_id})
  expect(h.bus.snapshot().video).toBe(0)
  expect(h.frames.captures).toBe(4)
})

test("two miniapp streams and a runtime-style subscriber share one capture per tick", async () => {
  const h = harness()
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video", video: {fps: 2}}})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video", video: {fps: 1}}})
  h.bus.subscribe({id: "runtime:a", video: {rule: {interval_ms: 1000, min_period_ms: 250}, frame: () => true}})
  for (let i = 0; i < 10; i++) {h.setTime(1000 + i * 500); await h.bus.tick(); h.drain()}
  expect(h.frames.captures).toBe(10)
  expect(h.forwarded.filter(f => String(f[1]).includes("str_video")).length).toBe(15)
})

test("permission, device and power rules are enforced with contract errors", async () => {
  const h = harness()
  expect(await failure(h.request("quiet", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}))).toMatchObject({code: "aios.error.permission_denied", missing_permissions: ["aios.permission.camera"]})
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video", video: {fps: 5}}}))).toMatchObject({code: "aios.error.invalid_payload", path: "video.fps"})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio", audio: {chunk_ms: 20}}})
  expect(h.microphone.at(-1)).toBe(true)
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}))).toMatchObject({code: "aios.error.unsupported_operation"})
  const both = harness({simultaneous: true})
  await both.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio"}})
  expect((await both.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}) as {source: string}).source).toBe("video")
  const low = harness({battery: 5})
  expect(await failure(low.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}))).toMatchObject({code: "aios.error.unsupported_operation", retryable: true})
  const reduced = harness({battery: 15})
  expect((await reduced.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video", video: {fps: 2}}}) as {video: {fps: number}}).video.fps).toBe(1)
  expect(await failure(h.request("shop", {type: "aios_perception_nope"}))).toMatchObject({code: "aios.error.unsupported_operation"})
})

test("audio streams are re-cut into fixed chunks and a gap discards the partial chunk", async () => {
  const h = harness()
  const opened = await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio", audio: {chunk_ms: 40}}}) as {stream_id: string; audio: unknown}
  expect(opened.audio).toEqual({sample_rate_hz: 16000, format: "pcm_s16le", chunk_ms: 40})
  h.setTime(1100); h.bus.pcm(new Uint8Array(3200), 1100) // 100 ms → two 40 ms chunks, 20 ms left over
  expect(h.forwarded.map(f => (f[2] as {seq: number; samples: number; captured_at: number}).seq)).toEqual([1, 2])
  expect(h.forwarded[0][2]).toMatchObject({source: "audio", mime: "audio/pcm", samples: 640, captured_at: 1_790_000_001_040})
  expect((h.forwarded[1][2] as {captured_at: number}).captured_at).toBe(1_790_000_001_080)
  h.setTime(1120); h.bus.pcm(new Uint8Array(640), 1120) // contiguous 20 ms completes the third chunk
  expect(h.forwarded).toHaveLength(3)
  h.setTime(5000); h.bus.pcm(new Uint8Array(640), 5000) // a gap: the stale partial is dropped, 20 ms is not enough
  expect(h.forwarded).toHaveLength(3)
  h.adapter.unregistered("shop")
  expect(h.bus.snapshot().audioSinks).toBe(0); expect(h.microphone.at(-1)).toBe(false)
})

test("subscriptions, readings and their events go through the backend with the miniapp's permissions", async () => {
  const h = harness()
  const status = await h.request("shop", {type: PERCEPTION_REQUEST.SUBSCRIBE, subscription: {schema_version: "v1alpha", id: "enter-supermarket", when: {kind: "signal", expr: {signal: "place.category", op: "eq", value: "shopping.supermarket"}}}})
  expect(status).toMatchObject({subscription_id: "enter-supermarket", state: "active"})
  expect(await failure(h.request("quiet", {type: PERCEPTION_REQUEST.SUBSCRIBE, subscription: {schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {signal: "place.category", op: "eq", value: "shopping"}}}}))).toMatchObject({code: "aios.error.permission_denied"})
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.SUBSCRIBE, subscription: {schema_version: "v1alpha", id: "x", when: {kind: "signal", expr: {signal: "place.category", op: "eq", value: "walmart"}}}}))).toMatchObject({code: "aios.error.invalid_condition"})
  h.hub.setLocation({lat: 31.2355, lng: 121.4795, timestamp: 1})
  const event = h.forwarded.find(f => f[1] === "aios_perception_event")
  expect(event?.[0]).toBe("shop")
  expect(validateSubscriptionEvent(event?.[2]).ok).toBe(true)
  const reading = await h.request("shop", {type: PERCEPTION_REQUEST.READ_SIGNAL, signal: "place.category"}) as {value: unknown}
  expect(reading.value).toBe("shopping.supermarket"); expect(validateSignalReading(reading).ok).toBe(true)
  expect(await h.request("quiet", {type: PERCEPTION_REQUEST.READ_SIGNAL, signal: "place.category"})).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  expect(await h.request("quiet", {type: PERCEPTION_REQUEST.READ_SIGNAL, signal: "time.local"})).toMatchObject({available: false, unavailable_reason: "no_data_yet"})
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.READ_SIGNAL, signal: "head.dwell"}))).toMatchObject({code: "aios.error.unknown_signal"})
  expect(await h.request("shop", {type: PERCEPTION_REQUEST.PAUSE, request: {schema_version: "v1alpha", subscription_id: "enter-supermarket", for_ms: 60000}})).toMatchObject({state: "paused"})
  expect(h.forwarded.at(-1)?.[1]).toBe("aios_perception_state")
  expect(await h.request("shop", {type: PERCEPTION_REQUEST.RESUME, request: {schema_version: "v1alpha", subscription_id: "enter-supermarket"}})).toMatchObject({state: "active"})
  expect((await h.request("shop", {type: PERCEPTION_REQUEST.LIST}) as unknown[]).length).toBe(1)
  expect(await h.request("shop", {type: PERCEPTION_REQUEST.UNSUBSCRIBE, request: {schema_version: "v1alpha", subscription_id: "enter-supermarket"}})).toBeUndefined()
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.UNSUBSCRIBE, request: {schema_version: "v1alpha", subscription_id: "enter-supermarket"}}))).toMatchObject({code: "aios.error.not_found"})
})

test("LatestQueue keeps the newest N and counts what it dropped", () => {
  const queue = new LatestQueue<number>(2)
  queue.push(1); queue.push(2); queue.push(3); queue.push(4)
  expect(queue.dropped).toBe(2); expect(queue.shift()).toBe(3); expect(queue.shift()).toBe(4); expect(queue.shift()).toBeUndefined()
})

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))
test("a managed Experience must pass backend sensor-use even when its App manifest grants the sensor", async () => {
  const calls: string[] = []
  const h = harness({sensorUse: async (_owner, permission, useId) => {calls.push(`${permission}:${useId}`); return false}})
  expect(await failure(h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}))).toMatchObject({code: "aios.error.permission_denied"})
  expect(h.bus.snapshot().video).toBe(0)
  h.hub.set("place.category", "shopping.supermarket")
  expect(await h.request("shop", {type: PERCEPTION_REQUEST.READ_SIGNAL, signal: "place.category"})).toMatchObject({available: false, unavailable_reason: "permission_denied"})
  expect(calls).toHaveLength(2)
})

test("ordinary Apps keep manifest permissions when the Host explicitly returns undefined", async () => {
  const h = harness({sensorUse: async () => undefined})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}})
  await h.bus.tick(); h.drain()
  expect(h.forwarded).toHaveLength(1)
  expect(await failure(h.request("quiet", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}}))).toMatchObject({code: "aios.error.permission_denied"})
})

test("each managed video delivery revalidates permission, and revocation closes the bus stream", async () => {
  let allowed = true
  const uses: string[] = []
  const h = harness({granted: {shop: []}, sensorUse: async (_owner, _permission, useId) => {uses.push(useId); return allowed}})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}})
  await h.bus.tick(); h.drain()
  expect(h.forwarded).toEqual([])
  await flush()
  expect(h.forwarded).toHaveLength(1)
  allowed = false
  h.setTime(1500); await h.bus.tick(); h.drain(); await flush()
  expect(h.forwarded).toHaveLength(1)
  expect(h.bus.snapshot().video).toBe(0)
  expect(uses).toHaveLength(3)
  expect(new Set(uses).size).toBe(3)
})

test("audio samples wait for permission checks and a failed check closes the microphone stream", async () => {
  let calls = 0
  let release!: (value: boolean) => void
  const h = harness({sensorUse: async () => {
    if (++calls === 1) return true
    return new Promise<boolean>(resolve => {release = resolve})
  }})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio"}})
  h.bus.pcm(new Uint8Array(1280), 1040)
  expect(h.forwarded).toEqual([])
  release(true); await flush()
  expect(h.forwarded).toHaveLength(1)
  h.bus.pcm(new Uint8Array(1280), 1080)
  release(false); await flush()
  expect(h.forwarded).toHaveLength(1)
  expect(h.bus.snapshot().audioSinks).toBe(0)
  expect(h.microphone.at(-1)).toBe(false)
})

test("stopping an Experience while a stream authorization is pending cannot reopen its sensors", async () => {
  let release!: (value: boolean) => void
  const h = harness({sensorUse: () => new Promise(resolve => {release = resolve})})
  const pending = h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio"}})
  h.adapter.unregistered("shop")
  release(true)
  expect(await failure(pending)).toMatchObject({code: "aios.error.permission_denied"})
  expect(h.bus.snapshot().audioSinks).toBe(0)
})

test("a managed stream never falls back to App grants after its Experience mapping or connection fails", async () => {
  let count = 0
  const h = harness({sensorUse: async () => ++count === 1 ? true : undefined})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}})
  await h.bus.tick(); h.drain(); await flush()
  expect(h.forwarded).toEqual([])
  expect(h.bus.snapshot().video).toBe(0)
})

test("adapter listeners restart once after a Host stop/start", async () => {
  const h = harness()
  h.adapter.close()
  h.adapter.start(); h.adapter.start()
  await h.request("shop", {type: PERCEPTION_REQUEST.SUBSCRIBE, subscription: {schema_version: "v1alpha", id: "restart-watch", when: {kind: "signal", expr: {signal: "place.category", op: "eq", value: "shopping.supermarket"}}}})
  h.hub.setLocation({lat: 31.2355, lng: 121.4795, timestamp: 1})
  expect(h.forwarded.filter(f => f[1] === "aios_perception_event")).toHaveLength(1)
})

test('only live managed video streams receive program refs and report with reauthorization',async()=>{
 let allowed=true;const reports:any[]=[],revoked:string[]=[]
 const h=harness({sensorUse:async()=>allowed,programs:{references:()=>[{ref:'opaque',program_id:'p'}],revoke:id=>revoked.push(id),report:async(owner,stream,report,current)=>{await current();reports.push({owner,stream,report});return {accepted:true}}}})
 const opened:any=await h.request('shop',{type:PERCEPTION_REQUEST.STREAM_START,request:{schema_version:'v1alpha',source:'video'}})
 await h.bus.tick();h.drain();await new Promise(r=>setTimeout(r,0));h.drain()
 expect((h.forwarded[0][2] as any).reality).toEqual([{ref:'opaque',program_id:'p'}])
 await h.request('shop',{type:PERCEPTION_REQUEST.PROGRAM_REPORT,stream_id:opened.stream_id,report:{ref:'opaque',state:'match'}});expect(reports).toHaveLength(1)
 await expect(h.request('other',{type:PERCEPTION_REQUEST.PROGRAM_REPORT,stream_id:opened.stream_id,report:{ref:'opaque',state:'match'}})).rejects.toThrow()
 allowed=false;await expect(h.request('shop',{type:PERCEPTION_REQUEST.PROGRAM_REPORT,stream_id:opened.stream_id,report:{ref:'opaque',state:'match'}})).rejects.toThrow();expect(revoked).toContain(opened.stream_id);expect(reports).toHaveLength(1);h.adapter.close()
})

for (const failed of ["permission_false", "permission_error"] as const) test(`managed stream ${failed} stays closed after recovery until explicit start`, async () => {
  let mode: string = "ok"
  const trace: any[] = []
  const h = harness({trace: event => trace.push(event), sensorUse: async () => {
    if (mode === "permission_error") throw Error("private error must not be logged")
    return mode === "ok"
  }})
  const open = () => h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}})
  await open()
  await h.bus.tick(); h.drain(); await flush()
  expect(h.forwarded).toHaveLength(1)
  mode = failed
  h.setTime(1500); await h.bus.tick(); h.drain(); await flush()
  expect(h.bus.snapshot().video).toBe(0)
  mode = "ok"
  h.setTime(2000); await h.bus.tick(); h.drain(); await flush()
  expect(h.forwarded).toHaveLength(1)
  expect(trace.filter(e => e.stage === "managed_stream.terminated")).toEqual([{stage: "managed_stream.terminated", stream_id: "str_video_id1", cause: failed}])
  await open()
  h.setTime(2500); await h.bus.tick(); h.drain(); await flush()
  expect(h.forwarded).toHaveLength(2)
  expect(JSON.stringify(trace)).not.toContain("private error")
})

test("managed frame diagnostics are counted and sampled without media or references", async () => {
  const trace: any[] = []; let count = 0
  const h = harness({trace: event => trace.push(event), sensorUse: async () => true,
    programs: {references: () => ++count % 2 ? [{ref: "secret-ref", program_id: "p"}] : [], revoke: () => {}, report: async () => ({})}})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "video"}})
  for (let i = 0; i < 21; i++) {h.setTime(1000 + i * 500); await h.bus.tick(); h.drain(); await flush()}
  expect(trace).toEqual([
    {stage: "managed_stream.frames", stream_id: "str_video_id1", frames: 1, with_reference: 1, without_reference: 0},
    {stage: "managed_stream.frames", stream_id: "str_video_id1", frames: 20, with_reference: 10, without_reference: 10},
  ])
  expect(h.forwarded).toHaveLength(21)
})

test("a retired stream logs local replacement when pending permission completes", async () => {
  const trace: any[] = []; const pending: Array<(value: boolean) => void> = []; let opening = true
  const h = harness({trace: event => trace.push(event), sensorUse: async () => {
    if (opening) return true
    return await new Promise<boolean>(resolve => pending.push(resolve))
  }})
  await h.request("shop", {type: PERCEPTION_REQUEST.STREAM_START, request: {schema_version: "v1alpha", source: "audio"}})
  opening = false
  h.bus.pcm(new Uint8Array(1280), 1040)
  h.bus.pcm(new Uint8Array(1280), 1080)
  expect(pending.length).toBe(1)
  h.adapter.unregistered("shop")
  for (const resolve of pending) resolve(true)
  await flush()
  expect(trace).toEqual([{stage: "managed_stream.terminated", stream_id: "str_audio_id1", cause: "local_stream_replaced"}])
  expect(h.forwarded).toHaveLength(0)
})

test('program expiry uses the same epoch clock as delivered frame timestamp',async()=>{
 const h=harness({sensorUse:async()=>true,programs:{references:()=>[{ref:'opaque',program_id:'p',retention_ms:30000,expires_at_ms:31000}],revoke:()=>{},report:async()=>({})}})
 await h.request('shop',{type:PERCEPTION_REQUEST.STREAM_START,request:{schema_version:'v1alpha',source:'video'}})
 await h.bus.tick();h.drain();await flush();h.drain();const chunk:any=h.forwarded[0][2]
 expect(chunk.reality[0]).toEqual({ref:'opaque',program_id:'p',retention_ms:30000,expires_at_ms:chunk.captured_at+30000});h.adapter.close()
})

test('managed perception still authorizes opening and every frame; guessed stream cannot stop or report it',async()=>{
 let allowed=false,calls=0;const h=harness({sensorUse:async()=>{calls++;return allowed},programs:{references:()=>[],revoke:()=>{},report:async()=>({})}})
 const start=()=>h.request('shop',{type:PERCEPTION_REQUEST.STREAM_START,request:{schema_version:'v1alpha',source:'video'}})
 await expect(start()).rejects.toThrow();expect(h.bus.snapshot().video).toBe(0)
 allowed=true;const open:any=await start();const openingCalls=calls
 await h.bus.tick();h.drain();await flush();h.drain();expect(calls).toBeGreaterThan(openingCalls);expect(h.forwarded).toHaveLength(1);expect(h.forwarded[0][0]).toBe('shop')
 await h.request('quiet',{type:PERCEPTION_REQUEST.STREAM_STOP,stream_id:open.stream_id});expect(h.bus.snapshot().video).toBe(1)
 await expect(h.request('quiet',{type:PERCEPTION_REQUEST.PROGRAM_REPORT,stream_id:open.stream_id,report:{ref:'guess',state:'match'}})).rejects.toThrow()
 allowed=false;h.setTime(1500);await h.bus.tick();h.drain();await flush();h.drain();expect(h.forwarded).toHaveLength(1);expect(h.bus.snapshot().video).toBe(0);h.adapter.close()
})


test("950 recertified native packets retain every byte through clock mapping and 100ms shared chunks", async () => {
  const h=harness();let now=1001
  const errors:string[]=[]
  const clock=new AudioCaptureClock(()=>now,()=>now+9000,e=>errors.push(e))
  await h.request("shop", {type:PERCEPTION_REQUEST.STREAM_START, request:{schema_version:"v1alpha",source:"audio",audio:{chunk_ms:100}}})
  const expected=Buffer.alloc(950*640)
  for(let i=0;i<950;i++) {
    const end=1000+i*20;now=end+1+(i%3);h.setTime(now)
    const pcm=Buffer.alloc(640);for(let j=0;j<640;j++)pcm[j]=(i*640+j)%251
    pcm.copy(expected,i*640)
    const mapped=clock.map({captureClock:"audio_record_monotonic",captureStream:"x3",captureTimestampStatus:"ready",captureFrameEnd:(i+1)*320,captureEndNativeMs:end+9000,captureLowerErrorMs:-2,captureUpperErrorMs:0},pcm.length)!
    expect(mapped.endMs).toBe(end);expect(mapped.endMs).toBeLessThanOrEqual(now)
    h.bus.pcm(pcm,mapped.endMs,mapped.metadata)
  }
  expect(errors).toEqual([]);expect(h.forwarded).toHaveLength(190)
  const chunks=h.forwarded.map(item=>item[2] as {data_base64:string;captured_at:number})
  expect(Buffer.concat(chunks.map(c=>Buffer.from(c.data_base64,"base64")))).toEqual(expected)
  for(let i=1;i<chunks.length;i++)expect(chunks[i].captured_at-chunks[i-1].captured_at).toBe(100)
  h.adapter.unregistered("shop");expect(h.bus.wantsAudio()).toBe(false)
})
