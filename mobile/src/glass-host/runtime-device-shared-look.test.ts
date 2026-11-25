import {URL} from "node:url"
import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"
import {GLASS_LOOK_TIMING} from "../../../aios/packages/glass-contract/src/look-timing"
import {PerceptionBus, type PerceptionFrame} from "./perception/bus"
import {GlassFrameSource} from "./perception/sources"
import {VisualPreparation} from "./perception/visual-preparation"
import {isAssistantExperienceActivity} from "./assistant-experience"

const flush = async () => {for (let i = 0; i < 40; i++) await Promise.resolve()}
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => {resolve = ok; reject = fail})
  return {promise, resolve, reject}
}
type Caps = {deviceId: string; connected: boolean; camera: boolean; simultaneousAudioVideo: boolean}
type Photo = {requestId: string; photoUrl: string; size: number; deviceId?: string; frameAgeMs?: number; captureLowerBoundMs?: number}
type LookResult = {data: string; mimeType: string; deviceId: string; capturedAt: number; monotonicMs: number; hearingPaused: boolean; frameDiff?: number;
  lookTiming?: {phone_total_ms: number; preflight_ms: number; frame_wait_ms: number; postflight_ms: number; frame_age_ms: number}}
type Bridge = {setSuspended(value: boolean): void; source(config: unknown): Promise<unknown>; look(signal?: AbortSignal): Promise<LookResult>; close(): void; credentials: unknown; epoch: number;
  capabilities(): Promise<Caps>; captureBusy: boolean; captureAbort?: AbortController; connect(value: {baseUrl: string; token: string}): void}

// Run the actual bridge, Bus and continuous source with isolated Native/storage ports.
// No React Native import, device, account, camera, transport or filesystem asset is used.
function fixture(x3 = false) {
  let controllerOnline = false, ticketRequests = 0
  let time = 1000, nextTimer = 0, nextId = 0, meta = true, nativeCaptures = 0, audioPackets = 0
  let hostPermissionFailure: string | undefined, selectedPresent = true, nativeContinuousOwner = false, hfpReady = true
  const wallOrigin = 1_800_000_000_000
  const caps: Caps = {deviceId: "isolated-meta", connected: true, camera: true, simultaneousAudioVideo: true}
  const timers = new Map<number, {at: number; fn: () => void}>()
  const order: string[] = [], errors: unknown[] = [], received: PerceptionFrame[] = [], logs: Array<{label: string; value: unknown}> = []
  const owners = new Map<string, boolean>([["voice", true]])
  const setTimer = (fn: () => void, ms: number) => {const id = ++nextTimer; timers.set(id, {at: time + ms, fn}); return id}
  const route = () => ({state: [...owners.values()].some(Boolean) ? "recording" : "idle", targetName: "isolated"})
  const microphone = (owner: string, enabled: boolean) => {owners.set(owner, enabled); order.push(`mic:${owner}:${enabled}`)}
  const photo = (tag: string, frameAgeMs = 0): Photo => ({requestId: tag, photoUrl: `file:///private/aios-media/assets/${tag}.jpg`,
    size: 20, deviceId: caps.deviceId, frameAgeMs})
  let nextPhoto: Promise<Photo> | undefined, nextRead: Promise<void> | undefined, nextDiff: Promise<void> | undefined, nextPermission: Promise<boolean> | undefined
  let nextSourceCapabilities: Promise<Caps> | undefined
  const frames = new GlassFrameSource({
    now: () => time, owner: "aios.perception.bus", isMeta: () => meta && !x3,
    capabilities: async () => {const pending = nextSourceCapabilities; nextSourceCapabilities = undefined; return pending ?? {...caps}}, conflict: () => null,
    hfp: () => ({wanted: [...owners.values()].some(Boolean), ready: hfpReady && route().state === "recording"}),
    sleep: ms => new Promise<void>(resolve => {setTimer(resolve, ms)}),
    warmup: async () => {order.push("camera_warm"); nativeContinuousOwner = true},
    takePhoto: async () => {order.push("bus_capture"); nativeCaptures++; const pending = nextPhoto; nextPhoto = undefined; return pending ?? photo(`bus-${nativeCaptures}`)},
    // Existing native one-shot snapshots hand owner back to warm idle before returning;
    // cancel(bus owner) then refuses a mismatched owner rather than closing DAT.
    release: async () => {
      order.push(`${nativeContinuousOwner ? "camera_close" : "camera_release_unowned"}:hfp=${route().state}`)
      nativeContinuousOwner = false
    },
    readBase64: async url => {order.push("bus_read"); const pending = nextRead; nextRead = undefined; await pending; return url.slice(url.lastIndexOf("/") + 1, -4)},
    discard: async () => {order.push("bus_discard")}, frameDiff: async () => {order.push("bus_diff"); const pending = nextDiff; nextDiff = undefined; await pending; return 0},
    resetFrameDiff: () => {}, id: () => String(++nextId), error: error => errors.push(error),
  })
  const bus = new PerceptionBus({now: () => time, capture: ready => frames.capture(ready),
    microphone: enabled => microphone("bus", enabled), videoWanted: (wanted, continuous) => frames.setWanted(wanted, continuous), error: error => errors.push(error)})
  const stopOriginal = bus.subscribe({id: "continuous", video: {rule: {interval_ms: 250, min_period_ms: 250},
    frame: frame => {received.push(frame); return true}}, audio: {pcm: () => {audioPackets++}, paused: () => {order.push("audio_gap")}}})
  const photos = {
    takePhoto: async () => {order.push("exclusive_capture"); return photo("exclusive")},
    cancelForApp: async (_owner: string, confirmed?: () => void) => {order.push("exclusive_cancel"); confirmed?.()},
  }
  class Perception {
    pause() {order.push("perception_pause"); bus.pause()}
    resume() {order.push("perception_resume"); bus.resume()}
    wantsAudio() {return bus.wantsAudio()}
    close() {order.push("perception_close")}
  }
  const voice = {isActive: () => true, pause: () => {order.push("voice_pause")}, resume: () => {order.push("voice_resume")}, stop: async () => {order.push("voice_stop")}}
  const source = ts.createSourceFile("bridge.ts", readFileSync(new URL("./runtime-device-bridge.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true)
  const code = source.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(source)).join("\n")
    .replace("export class RuntimeDeviceBridge", "class RuntimeDeviceBridge")
  const compiled = ts.transpileModule(code, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}}).outputText
  const x3Identity = {}
  const bindings = {isX3Selected: () => x3 && meta,
    x3Host: {controller: {identity: () => x3Identity}},
    VisualPreparation, isAssistantExperienceActivity, isAiosPaused: () => false,
    BluetoothSdk: {getSelectedBluetoothAudio: route, measureRuntimeFrame: async () => 0, resetRuntimeFrameComparison: () => {}},
    fs: {documentDirectory: "file:///private/", EncodingType: {Base64: "base64"}, readAsStringAsync: async () => "exclusive-image"},
    micStateCoordinator: {setOwnerRequirements: (owner: string, value: {pcm: boolean}) => microphone(owner, value.pcm),
      requirements: () => ({pcm: [...owners.values()].some(Boolean), lc3: false})},
    phonePhotoCoordinator: photos, RuntimePerception: Perception, perceptionHost: () => ({bus, frames}), VIDEO_FPS: [1, 2, 7, 15, 24, 30],
    GLASS_LOOK_TIMING, RUNTIME_VOICE_MIC_OWNER: "voice", mediaId: () => String(++nextId), isMetaSelected: () => meta && !x3,
    performance: {now: () => time}, Date: {now: () => wallOrigin + time}, BgTimer: {setTimeout: setTimer, clearTimeout: (id: number) => timers.delete(id)},
    appDataSessions: {configure: () => {}}, console: {info: (label: string, value: unknown) => logs.push({label, value})},
    HttpDataProvider: class {},
    cameraAllowed: async () => {if (hostPermissionFailure) throw Object.assign(Error("private/path/must-not-be-logged"), {code: hostPermissionFailure})},
    requireMetaNative: () => ({checkCameraPermission: async () => {
      const pending = nextPermission; nextPermission = undefined; return pending ?? caps.camera
    }}),
    metaDevice: {snapshot: async () => {order.push(`snapshot:${caps.deviceId}`); return {selected: caps.deviceId,
      devices: selectedPresent ? [{id: caps.deviceId, name: "isolated", available: caps.connected}] : []}}},
    avCoordination: {step() {}},
  }
  const BridgeClass = new Function(...Object.keys(bindings), compiled + "return RuntimeDeviceBridge;")(...Object.values(bindings)) as new(controller: unknown, voice: unknown) => Bridge
  const bridge = new BridgeClass({reportError: (error: unknown) => errors.push(error), getSnapshot: () => ({connection: controllerOnline ? "online" : "offline"}),
    gateway: async () => {ticketRequests++; return new Promise(() => {})}}, voice)
  const realCapabilities = bridge.capabilities.bind(bridge)
  bridge.credentials = {baseUrl: "http://isolated", token: "test"}
  bridge.capabilities = async () => ({...caps})
  return {bridge, bus, frames, caps, order, errors, received, logs, timers, owners, photo, photos, wallOrigin, stopOriginal, realCapabilities,
    setControllerOnline: () => {controllerOnline = true}, ticketRequests: () => ticketRequests,
    warm: async () => {await bus.tick(); expect(frames.isHeld()).toBe(true); order.length = 0},
    deferPhoto: (pending: Promise<Photo>) => {nextPhoto = pending},
    deferRead: (pending: Promise<void>) => {nextRead = pending}, deferDiff: (pending: Promise<void>) => {nextDiff = pending},
    deferPermission: (pending: Promise<boolean>) => {nextPermission = pending},
    deferSourceCapabilities: (pending: Promise<Caps>) => {nextSourceCapabilities = pending},
    delayHfp: () => {hfpReady = false}, readyHfp: () => {hfpReady = true},
    failHostPermission: (code?: string) => {hostPermissionFailure = code},
    removeSelectedDevice: () => {selectedPresent = false},
    selectAway: () => {meta = false}, time: () => time, captures: () => nativeCaptures, audioPackets: () => audioPackets,
    dropEpoch: () => {bridge.epoch++; bridge.credentials = null},
    switchAccount: () => {bridge.connect({baseUrl: "http://isolated", token: "next-account"})},
    advance: async (ms: number) => {
      const target = time + ms; await flush()
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        time = next[1].at; timers.delete(next[0]); next[1].fn(); await flush()
      }
      time = target; await flush()
    },
  }
}

const expectSharedIntact = (f: ReturnType<typeof fixture>) => {
  expect(f.order.some(value => value.startsWith("camera_close"))).toBe(false)
  expect(f.order).not.toContain("voice_pause")
  expect(f.order).not.toContain("voice_resume")
  expect(f.order).not.toContain("voice_stop")
  expect(f.order).not.toContain("perception_pause")
  expect(f.order).not.toContain("perception_resume")
  expect(f.order).not.toContain("audio_gap")
  expect(f.order).not.toContain("exclusive_capture")
  expect(f.order).not.toContain("exclusive_cancel")
  expect(f.order.some(value => value.startsWith("mic:") && value.endsWith(":false"))).toBe(false)
  expect(f.frames.isHeld()).toBe(true)
  expect(f.bridge.captureBusy).toBe(false)
  expect(f.bus.ids()).toEqual(["continuous"])
  expect(f.bus.snapshot().paused).toBe(false)
  expect(f.owners.get("voice")).toBe(true)
  const audioPackets = f.audioPackets(); f.bus.pcm(new Uint8Array(640))
  expect(f.audioPackets()).toBe(audioPackets + 1)
}


// The approved current-frame contract replaces the older post-subscription-only
// expectation. Keep cancellation, identity, freshness and microphone coverage.
test("warm Meta look uses a fresh cached Bus image without closing camera or pausing voice", async () => {
  const f = fixture(); await f.warm(); await f.advance(250)
  expect(await f.bridge.look()).toMatchObject({data: "bus-1", hearingPaused: false, frameDiff: 0})
  expectSharedIntact(f)
  expect(f.captures()).toBe(1)
  expect(f.logs).toEqual([{label: "AIOS_D21_LOOK_SHARED", value: {event: "subscribed", elapsedMs: 0}},
    {label: "AIOS_D21_LOOK_SHARED", value: {event: "success", elapsedMs: 0}},
    {label: "AIOS_LOOK_TIMING", value: {frame_wait_ms: 0, postflight_ms: 0, frame_age_ms: 250,
      phone_total_ms: 0, preflight_ms: 0}}])
})

test("X3 look shares the guardian's in-flight photo instead of issuing a second capture", async () => {
  const f = fixture(true), photo = deferred<Photo>()
  f.deferPhoto(photo.promise)
  const capture = f.bus.tick(); await flush()
  const look = f.bridge.look(); await flush()
  expect(f.captures()).toBe(1)
  expect(f.order).not.toContain("exclusive_capture")
  photo.resolve({...f.photo("x3-shared"), captureLowerBoundMs: f.time()})
  expect(await look).toMatchObject({data: "x3-shared", hearingPaused: false})
  await capture; expect(f.captures()).toBe(1); expectSharedIntact(f)
})

test("X3 shared photo keeps its real BLE transfer age and bypasses pending guardian analysis", async () => {
  const f = fixture(true), photo = deferred<Photo>(), analysis = deferred<void>()
  f.deferPhoto(photo.promise); f.deferDiff(analysis.promise)
  const capture = f.bus.tick(); await flush()
  const look = f.bridge.look(); await flush()
  await f.advance(3000)
  photo.resolve({...f.photo("x3-delayed"), captureLowerBoundMs: 1000})
  expect(await look).toMatchObject({data: "x3-delayed", monotonicMs: 1000,
    lookTiming: {frame_age_ms: 3000}})
  expect(f.captures()).toBe(1); expect(f.received).toHaveLength(0)
  analysis.resolve(); await capture; expectSharedIntact(f)
})

test("a look joining a physical capture accepts its still fresh frame without waiting another sample", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const tick = f.bus.tick(); await flush()
  const result = f.bridge.look(); await flush()
  expect(f.captures()).toBe(2)
  photo.resolve(f.photo("already-in-flight")); await tick
  expect(await result).toMatchObject({data: "already-in-flight", hearingPaused: false})
  expect(f.captures()).toBe(2); expectSharedIntact(f)
})

test("stale or future captured timestamps fail clearly and cannot be made fresh by file processing", async () => {
  for (const age of [5000, -1]) {
    const f = fixture(); await f.warm(); await f.advance(1001)
    f.deferPhoto(Promise.resolve(f.photo("invalid", age)))
    await expect(f.bridge.look()).rejects.toThrow("LOOK_STALE_FRAME")
    expectSharedIntact(f)
  }
})

test("fresh static-scene images keep the conservative capture time", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const captured = f.time() - 100
  f.deferPhoto(Promise.resolve(f.photo("fresh-static-scene", 100)))
  expect(await f.bridge.look()).toMatchObject({data: "fresh-static-scene", monotonicMs: captured,
    capturedAt: f.wallOrigin + captured, hearingPaused: false})
  await flush()
  expect(f.received.at(-1)?.frameDiff).toBe(0)
  expectSharedIntact(f)
})

test("delayed reading cannot label an old image as current", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const delayed = deferred<void>(), requestedAt = f.time()
  f.deferPhoto(Promise.resolve(f.photo("delayed", 100))); f.deferRead(delayed.promise)
  const result = f.bridge.look().catch(error => error); await flush()
  await f.advance(1200); delayed.resolve(); await flush()
  expect(await result).toMatchObject({message: "LOOK_STALE_FRAME"})
  expect(f.received.at(-1)?.captureLowerBoundMs).toBe(requestedAt - 100)
  expectSharedIntact(f)
})

test("a physical photo from another device cannot be labelled as the current selected glasses", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  f.deferPhoto(Promise.resolve({...f.photo("wrong-camera"), deviceId: "isolated-meta-B"}))
  await expect(f.bridge.look()).rejects.toThrow("GLASSES_IDENTITY_CHANGED")
  expectSharedIntact(f)
})

test("missing actual photo identity or invalid native age is refused", async () => {
  for (const unavailable of ["device", "age", "nan", "infinity", "negative"] as const) {
    const f = fixture(); await f.warm(); await f.advance(1001)
    const photo = f.photo("invalid-provenance")
    if (unavailable === "device") delete photo.deviceId
    else if (unavailable === "age") delete photo.frameAgeMs
    else photo.frameAgeMs = unavailable === "nan" ? NaN : unavailable === "infinity" ? Infinity : -1
    f.deferPhoto(Promise.resolve(photo))
    await expect(f.bridge.look()).rejects.toThrow(unavailable === "device" ? "GLASSES_IDENTITY_CHANGED" : "LOOK_STALE_FRAME")
    expectSharedIntact(f)
  }
})

test("current capabilities after permission and after capture detect a selected-device switch", async () => {
  const f = fixture(); await f.warm()
  const permission = deferred<boolean>(); f.deferPermission(permission.promise)
  const pending = f.realCapabilities(); f.caps.deviceId = "selected-B"; permission.resolve(true)
  expect((await pending).deviceId).toBe("selected-B")
  const validation = deferred<Caps>(); let calls = 0
  f.bridge.capabilities = () => ++calls === 1 ? Promise.resolve({...f.caps}) : validation.promise
  // The cached A photo is refused before validation, rather than relabelled from B's caps.
  await expect(f.bridge.look()).rejects.toThrow("GLASSES_IDENTITY_CHANGED")
  expectSharedIntact(f)
})

test("abort releases only look demand while an ongoing shared capture still serves the original subscriber", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
  expect(f.captures()).toBe(2)
  abort.abort(); expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
  photo.resolve(f.photo("after-abort")); await flush()
  expect(f.received.at(-1)?.data).toBe("after-abort")
  expect(f.logs.some(value => (value.value as any).event === "success")).toBe(false)
  expectSharedIntact(f)
})

test("source failure produces a failure promptly; a stuck shared capture is bounded by work deadline", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const result = f.bridge.look().catch(error => error); await flush(); photo.reject(Error("CAPTURE_FAILED")); await flush()
  expect(await result).toMatchObject({message: "CAPTURE_FAILED"}); expectSharedIntact(f)
  const stuck = fixture(); await stuck.warm(); await stuck.advance(1001)
  const blocked = deferred<Photo>(); stuck.deferPhoto(blocked.promise)
  const wait = stuck.bridge.look().catch(error => error); await stuck.advance(GLASS_LOOK_TIMING.workMs)
  expect(await wait).toMatchObject({code: "LOOK_WORK_DEADLINE"}); expectSharedIntact(stuck)
  blocked.resolve(stuck.photo("too-late")); await flush()
  expect(stuck.logs.some(value => (value.value as any).event === "success")).toBe(false)
})

test("preflight denial or epoch change never acquires a second camera owner", async () => {
  const denied = fixture(); await denied.warm(); denied.caps.camera = false
  await expect(denied.bridge.look()).rejects.toThrow("未连接或未授权"); expectSharedIntact(denied)
  const f = fixture(); await f.warm(); const permission = deferred<Caps>(); f.bridge.capabilities = () => permission.promise
  const result = f.bridge.look().catch(error => error); f.dropEpoch(); permission.resolve({...f.caps}); await flush()
  expect(await result).toMatchObject({code: "OPERATION_CANCELLED"}); expectSharedIntact(f)
})

test("close aborts pending shared preflight or validation and never delivers a late image", async () => {
  for (const stage of ["preflight", "validation"] as const) {
    const f = fixture(); await f.warm(); await f.advance(250)
    const permission = deferred<Caps>(); let calls = 0
    f.bridge.capabilities = () => stage === "validation" && ++calls === 1 ? Promise.resolve({...f.caps}) : permission.promise
    const result = f.bridge.look().catch(error => error); await flush()
    const oldEpoch = f.bridge.epoch; f.bridge.close(); await flush()
    expect(f.bridge.epoch).toBe(oldEpoch + 1)
    expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
    permission.resolve({...f.caps}); await flush()
    expect(f.bus.ids()).toEqual(["continuous"]); expect(f.frames.isHeld()).toBe(true)
    expect(f.bridge.captureBusy).toBe(false)
    expect(f.order.some(value => value.startsWith("camera_close"))).toBe(false)
    expect(f.logs.some(value => (value.value as any).event === "success")).toBe(false)
    expect(f.timers.size).toBe(0)
  }
})

test("last original owner leaving during a pending look does not leak its temporary lease after abort", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
  f.stopOriginal(); expect(f.bus.snapshot().video).toBe(1); expect(f.frames.isHeld()).toBe(true)
  abort.abort(); expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
  expect(f.bus.ids()).toEqual([]); expect(f.frames.isHeld()).toBe(false)
  expect(f.order.filter(value => value.startsWith("camera_close"))).toHaveLength(1)
  photo.resolve(f.photo("after-last-owner")); await flush()
  expect(f.timers.size).toBe(0)
})

test("AV-incompatible look refuses without a handoff; a simultaneous second compatible look is refused", async () => {
  const incompatible = fixture(); await incompatible.warm(); incompatible.caps.simultaneousAudioVideo = false
  await expect(incompatible.bridge.look()).rejects.toThrow("LOOK_AV_NOT_SUPPORTED")
  expectSharedIntact(incompatible)
  const f = fixture(); await f.warm(); await f.advance(1001)
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const abort = new AbortController(), pending = f.bridge.look(abort.signal).catch(error => error); await flush()
  await expect(f.bridge.look()).rejects.toThrow("CAMERA_BUSY")
  abort.abort(); await pending; photo.resolve(f.photo("cancelled-second")); await flush(); expectSharedIntact(f)
})

test("cold Meta look with guardian demand starts the same source without pausing hearing", async () => {
  const f = fixture(); expect(f.frames.isHeld()).toBe(false)
  expect(await f.bridge.look()).toMatchObject({data: "bus-1", hearingPaused: false, monotonicMs: f.time()})
  expect(f.order.filter(value => value === "camera_warm")).toHaveLength(1)
  expect(f.order.filter(value => value === "bus_capture")).toHaveLength(1)
  expect(f.received.at(-1)?.data).toBe("bus-1")
  expectSharedIntact(f)
})

test("cold Meta look without original video acquires only temporary Bus demand and releases it", async () => {
  const f = fixture(); f.stopOriginal(); f.order.length = 0
  expect(f.bus.wantsVideo()).toBe(false); expect(f.frames.isHeld()).toBe(false)
  expect(await f.bridge.look()).toMatchObject({data: "bus-1", hearingPaused: false})
  expect(f.order).not.toContain("voice_pause"); expect(f.order).not.toContain("perception_pause")
  expect(f.order).not.toContain("voice_resume"); expect(f.order).not.toContain("exclusive_capture")
  expect(f.order).not.toContain("exclusive_cancel"); expect(f.order).not.toContain("mic:voice:false")
  expect(f.owners.get("voice")).toBe(true)
  expect(f.order).not.toContain("camera_warm")
  expect(f.order.filter(value => value.startsWith("camera_close"))).toEqual([])
  expect(f.order.filter(value => value.startsWith("camera_release_unowned"))).toEqual(["camera_release_unowned:hfp=recording"])
  expect(f.bus.ids()).toEqual([]); expect(f.frames.isHeld()).toBe(false)
  expect(f.bridge.captureBusy).toBe(false)
  expect(f.timers.size).toBe(0)
})

test.each(["diff", "layer2"] as const)("a lone look reaches the user image before unrelated continuous %s work", async stage => {
  const f = fixture(); f.stopOriginal()
  const blocked = deferred<void>()
  if (stage === "diff") f.deferDiff(blocked.promise)
  else f.frames.tap = () => blocked.promise
  let delivered: LookResult | undefined
  const result = f.bridge.look().then(value => {delivered = value; return value})
  try {
    await flush()
    expect(delivered).toMatchObject({data: "bus-1", hearingPaused: false})
    expect(f.order).not.toContain("bus_diff")
    expect(f.captures()).toBe(1)
    expect(f.bus.ids()).toEqual([])
    expect(f.owners.get("voice")).toBe(true)
  } finally {blocked.resolve(); await result}
})

test.each(["diff", "layer2"] as const)("look receives the shared JPEG before guardian %s finishes, with no early cleanup or second capture", async stage => {
  const f = fixture(), blocked = deferred<void>()
  const staged: string[] = []
  if (stage === "diff") f.deferDiff(blocked.promise)
  f.frames.tap = async url => {staged.push(url); if (stage === "layer2") await blocked.promise}
  let delivered: LookResult | undefined
  const result = f.bridge.look().then(value => {delivered = value; return value})
  try {
    await flush()
    expect(delivered).toMatchObject({data: "bus-1", monotonicMs: 1000, hearingPaused: false})
    expect(delivered?.frameDiff).toBeUndefined()
    expect(f.received).toHaveLength(0)
    expect(f.order).not.toContain("bus_discard")
    await f.advance(1200); await f.bus.tick()
    expect(f.captures()).toBe(1)
    expect(delivered?.monotonicMs).toBe(1000)
    blocked.resolve()
    await result; await flush()
    expect(f.received.at(-1)?.frameDiff).toBe(0)
    expect(f.received.at(-1)?.monotonicMs).toBe(1000)
    expect(staged).toHaveLength(1)
    expect(f.order).toContain("bus_discard")
    expect(f.captures()).toBe(1)
    expectSharedIntact(f)
  } finally {blocked.resolve(); await result}
})

test("a look joining an already-ready shared capture does not wait for its full analysis", async () => {
  const f = fixture(), blocked = deferred<void>()
  f.deferDiff(blocked.promise)
  const tick = f.bus.tick(); await flush()
  try {
    expect(await f.bridge.look()).toMatchObject({data: "bus-1", monotonicMs: 1000})
    expect(f.received).toHaveLength(0)
    expect(f.captures()).toBe(1)
    expect(f.order).not.toContain("bus_discard")
    expectSharedIntact(f)
  } finally {blocked.resolve(); await tick}
  expect(f.received.at(-1)?.frameDiff).toBe(0)
})

test.each(["epoch", "device", "camera", "abort"] as const)("a delayed JPEG after %s cannot deliver a late look while guardian analysis continues", async outcome => {
  const f = fixture(), read = deferred<void>(), full = deferred<void>()
  f.deferRead(read.promise); f.deferDiff(full.promise)
  const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
  if (outcome === "epoch") f.dropEpoch()
  else if (outcome === "device") f.caps.deviceId = "selected-B"
  else if (outcome === "camera") f.caps.camera = false
  else abort.abort()
  try {
    read.resolve(); await flush()
    expect(await result).toMatchObject({message: outcome === "device" ? "GLASSES_IDENTITY_CHANGED" :
      outcome === "camera" ? "眼镜相机未连接或未授权。" : "OPERATION_CANCELLED"})
    expect(f.logs.some(value => (value.value as {event: string}).event === "success")).toBe(false)
    expect(f.received).toHaveLength(0)
    expect(f.order).not.toContain("bus_discard")
    expectSharedIntact(f)
  } finally {read.resolve(); full.resolve(); await result; await flush()}
  expect(f.received.at(-1)?.frameDiff).toBe(0)
  expect(f.order).toContain("bus_discard")
})

test("guardian diff failure after a successful look still reports, cleans the file and delivers no partial guardian frame", async () => {
  const f = fixture(), full = deferred<void>(); f.deferDiff(full.promise)
  expect(await f.bridge.look()).toMatchObject({data: "bus-1"})
  expect(f.received).toHaveLength(0); expect(f.order).not.toContain("bus_discard")
  full.reject(Error("DIFF_FAILED")); await flush()
  expect(f.errors).toHaveLength(1)
  expect(f.errors[0]).toMatchObject({message: "DIFF_FAILED"})
  expect(f.received).toHaveLength(0); expect(f.order).toContain("bus_discard")
  await f.advance(1000) // The guardian retains its existing capture-error backoff.
  expect(await f.bridge.look()).toMatchObject({data: "bus-2"})
  await flush(); expect(f.received.at(-1)?.frameDiff).toBe(0)
  expect(f.captures()).toBe(2); expectSharedIntact(f)
})

test.each(["reading", "ready"] as const)("account switch with an independent video subscriber rejects old %s JPEG and preserves guardian full delivery", async phase => {
  const f = fixture(), read = deferred<void>(), full = deferred<void>()
  if (phase === "reading") f.deferRead(read.promise)
  f.deferDiff(full.promise)
  const tick = f.bus.tick(); await flush(); await f.advance(250)
  const originalFull = f.bus.requestFrame()
  f.switchAccount() // Real bridge teardown; the independent Host subscriber stays attached.
  let delivered: LookResult | undefined
  const next = f.bridge.look().then(frame => {delivered = frame; return frame})
  try {
    read.resolve(); await flush()
    expect(delivered).toBeUndefined(); expect(f.captures()).toBe(1)
    expect(f.received).toHaveLength(0); expect(f.order).not.toContain("bus_discard")
    expect(f.order.some(value => value.startsWith("camera_close"))).toBe(false)
    expect(f.frames.isHeld()).toBe(true)
    full.resolve(); await tick
    expect(await originalFull).toMatchObject({data: "bus-1", frameDiff: 0, monotonicMs: 1000})
    expect(await next).toMatchObject({data: "bus-2", monotonicMs: 1250})
    await flush()
    expect(f.received.map(frame => frame.data)).toEqual(["bus-1", "bus-2"])
    expect(f.received.map(frame => frame.frameDiff)).toEqual([0, 0])
    expect(f.captures()).toBe(2); expect(f.bus.ids()).toEqual(["continuous"])
    expect(f.order.filter(value => value === "camera_warm")).toHaveLength(1)
  } finally {read.resolve(); full.resolve(); await tick; await next}
})

test("look timing separates preflight, current-frame wait and postflight without refreshing capture time", async () => {
  const f = fixture(); f.stopOriginal()
  const preflight = deferred<Caps>(), postflight = deferred<Caps>(), photo = deferred<Photo>()
  let checks = 0
  f.bridge.capabilities = () => ++checks === 1 ? preflight.promise : postflight.promise
  f.deferPhoto(photo.promise)
  const result = f.bridge.look()
  try {
    await f.advance(20); preflight.resolve({...f.caps}); await flush()
    await f.advance(35); photo.resolve({...f.photo("timed"), captureLowerBoundMs: f.time()}); await flush()
    await f.advance(10); postflight.resolve({...f.caps})
    const value = await result
    expect(value.lookTiming).toEqual({phone_total_ms: 65, preflight_ms: 20, frame_wait_ms: 35,
      postflight_ms: 10, frame_age_ms: 10})
    expect(value.capturedAt).toBe(f.wallOrigin + f.time() - 10)
    expect(f.owners.get("voice")).toBe(true)
    expect(f.timers.size).toBe(0)
  } finally {
    preflight.resolve({...f.caps}); postflight.resolve({...f.caps}); photo.resolve(f.photo("cleanup"))
    await result.catch(() => {})
  }
})

test("cold Meta photo delivery does not wait for the former eight-second input recovery", async () => {
  const f = fixture()
  const photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const began = f.time(), result = f.bridge.look().catch(error => error)
  let delivered: LookResult | Error | undefined
  void result.then(value => {delivered = value}); await flush()
  await f.advance(13_210)
  photo.resolve({...f.photo("encoded-current"), captureLowerBoundMs: f.time()}); await flush()
  expect(delivered).toMatchObject({data: "encoded-current", hearingPaused: false})
  expect(f.time() - began).toBe(13_210)
  expect(f.order).not.toContain("voice_resume"); expectSharedIntact(f)
  await f.advance(8000)
  expect(await result).toMatchObject({data: "encoded-current", hearingPaused: false})
  expect(f.timers.size).toBe(0)
})

test("cold Meta camera denial or lost connection never pauses input or takes a photo", async () => {
  for (const capability of ["camera", "connected"] as const) {
    const f = fixture(); f.caps[capability] = false
    await expect(f.bridge.look()).rejects.toThrow("未连接或未授权")
    expect(f.order).not.toContain("voice_pause"); expect(f.order).not.toContain("perception_pause")
    expect(f.order).not.toContain("camera_warm"); expect(f.order).not.toContain("bus_capture")
    expect(f.order).not.toContain("exclusive_capture"); expect(f.order).not.toContain("exclusive_cancel")
    expect(f.frames.isHeld()).toBe(false); expect(f.bus.ids()).toEqual(["continuous"])
    expect(f.bridge.captureBusy).toBe(false); expect(f.timers.size).toBe(0)
  }
})

test("cold shared capture cancellation leaves the guardian running and refuses the late photo", async () => {
  const f = fixture(), photo = deferred<Photo>(); f.deferPhoto(photo.promise)
  const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
  expect(f.captures()).toBe(1)
  abort.abort(); expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
  photo.resolve(f.photo("cold-after-abort")); await flush()
  expect(f.received.at(-1)?.data).toBe("cold-after-abort")
  expect(f.logs.some(value => (value.value as {event: string}).event === "success")).toBe(false)
  expectSharedIntact(f); expect(f.timers.size).toBe(0)
})

test("cancelling a lone cold look during source permission or HFP wait cannot open the camera later", async () => {
  for (const stage of ["source_permission", "hfp"] as const) {
    const f = fixture(), permission = deferred<Caps>(); f.stopOriginal(); f.order.length = 0
    if (stage === "source_permission") f.deferSourceCapabilities(permission.promise); else f.delayHfp()
    const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
    expect(f.bus.snapshot().video).toBe(1); expect(f.captures()).toBe(0)
    abort.abort(); expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
    permission.resolve({...f.caps}); f.readyHfp(); await f.advance(4000)
    expect(f.order).not.toContain("camera_warm"); expect(f.order).not.toContain("bus_capture")
    expect(f.bus.ids()).toEqual([]); expect(f.frames.isHeld()).toBe(false)
    expect(f.timers.size).toBe(0)
    expect(f.logs.some(value => (value.value as {event: string}).event === "success")).toBe(false)
  }
})

test("cold Meta preflight stop, identity or work deadline never starts a photo or pauses hearing", async () => {
  for (const outcome of ["abort", "close", "epoch", "identity", "deadline"] as const) {
    const f = fixture(), permission = deferred<Caps>(); f.bridge.capabilities = () => permission.promise
    const abort = new AbortController(), result = f.bridge.look(abort.signal).catch(error => error); await flush()
    if (outcome === "abort") abort.abort()
    else if (outcome === "close") f.bridge.close()
    else if (outcome === "epoch") f.dropEpoch()
    else if (outcome === "identity") f.selectAway()
    else await f.advance(GLASS_LOOK_TIMING.workMs)
    permission.resolve({...f.caps}); await flush()
    expect(await result).toMatchObject({code: outcome === "deadline" ? "LOOK_WORK_DEADLINE" : outcome === "identity" ? "GLASSES_IDENTITY_CHANGED" : "OPERATION_CANCELLED"})
    if (outcome !== "close") expect(f.order).not.toContain("voice_pause")
    expect(f.order).not.toContain("perception_pause"); expect(f.order).not.toContain("camera_warm")
    expect(f.order).not.toContain("bus_capture"); expect(f.order).not.toContain("exclusive_capture")
    expect(f.order).not.toContain("exclusive_cancel")
    expect(f.bus.ids()).toEqual(["continuous"]); expect(f.frames.isHeld()).toBe(false)
    expect(f.bridge.captureBusy).toBe(false)
    expect(f.timers.size).toBe(0)
  }
})

test("cold Meta validation still refuses revoked camera or changed identity and preserves captured age", async () => {
  for (const outcome of ["camera", "connected", "av", "identity", "epoch", "stale"] as const) {
    const f = fixture(), photo = deferred<Photo>(); f.deferPhoto(photo.promise)
    const result = f.bridge.look().catch(error => error); await flush()
    expect(f.captures()).toBe(1)
    if (outcome === "camera") f.caps.camera = false
    else if (outcome === "connected") f.caps.connected = false
    else if (outcome === "av") f.caps.simultaneousAudioVideo = false
    else if (outcome === "identity") f.caps.deviceId = "selected-B"
    else if (outcome === "epoch") f.dropEpoch()
    else await f.advance(1001)
    photo.resolve({...f.photo("cold-validation"), deviceId: "isolated-meta"}); await flush()
    const code = outcome === "camera" || outcome === "connected" ? "眼镜相机未连接或未授权。" : outcome === "av" ? "LOOK_AV_CAPABILITY_CHANGED" :
      outcome === "identity" ? "GLASSES_IDENTITY_CHANGED" : outcome === "epoch" ? "OPERATION_CANCELLED" : "LOOK_STALE_FRAME"
    expect(await result).toMatchObject({message: code})
    expect(f.logs.some(value => (value.value as {event: string}).event === "success")).toBe(false)
    expectSharedIntact(f); expect(f.timers.size).toBe(0)
  }
})

test("incompatible cold and warm sources fail without changing either resident audio owner", async () => {
  for (const warm of [false, true]) {
    const f = fixture(); if (warm) await f.warm(); f.caps.simultaneousAudioVideo = false
    await expect(f.bridge.look()).rejects.toThrow("LOOK_AV_NOT_SUPPORTED")
    for (const event of ["voice_pause", "voice_resume", "perception_pause", "perception_resume", "exclusive_capture", "exclusive_cancel", "audio_gap"])
      expect(f.order).not.toContain(event)
    expect(f.order.some(value => value.startsWith("mic:") && value.endsWith(":false"))).toBe(false)
    expect(f.owners.get("voice")).toBe(true); expect(f.owners.get("bus")).toBe(true)
    const heard = f.audioPackets(); f.bus.pcm(new Uint8Array(640)); expect(f.audioPackets()).toBe(heard + 1)
    expect(f.bus.ids()).toEqual(["continuous"]); expect(f.bridge.captureBusy).toBe(false)
    expect(f.timers.size).toBe(0)
  }
})

test("a refused image cannot schedule a later microphone restore or block the next compatible look", async () => {
  const f = fixture(); await f.warm(); f.caps.simultaneousAudioVideo = false
  await expect(f.bridge.look()).rejects.toThrow("LOOK_AV_NOT_SUPPORTED")
  await f.advance(GLASS_LOOK_TIMING.restoreInputMs + 200)
  expect(f.order).not.toContain("voice_resume"); expect(f.errors).toEqual([])
  expect(f.logs.some(value => value.label === "AIOS_D21_LOOK_STAGE")).toBe(false)
  f.caps.simultaneousAudioVideo = true
  expect(await f.bridge.look()).toMatchObject({data: "bus-2", hearingPaused: false})
  expectSharedIntact(f); expect(f.timers.size).toBe(0)
})

test("non-Meta selection refuses without borrowing microphone or opening a Meta camera", async () => {
  const f = fixture(); f.selectAway(); f.caps.connected = false; f.caps.camera = false
  await expect(f.bridge.look()).rejects.toThrow()
  for (const event of ["voice_pause", "voice_resume", "perception_pause", "perception_resume", "exclusive_capture", "exclusive_cancel", "camera_warm", "bus_capture"])
    expect(f.order).not.toContain(event)
  expect(f.order.some(value => value.startsWith("mic:") && value.endsWith(":false"))).toBe(false)
  expect(f.owners.get("voice")).toBe(true)
  const heard = f.audioPackets(); f.bus.pcm(new Uint8Array(640)); expect(f.audioPackets()).toBe(heard + 1)
  expect(f.bus.ids()).toEqual(["continuous"]); expect(f.bridge.captureBusy).toBe(false)
  expect(f.timers.size).toBe(0)
})

test("camera capability diagnostics distinguish Host, SDK and DAT refusal only on state change", async () => {
  const f = fixture(), states = () => f.logs.filter(value => value.label === "AIOS_CAMERA_CAPABILITY_STATE")
    .map(value => value.value as {hostCameraGrant: boolean; sdkCameraPermission: boolean | null; connected: boolean; reasons: string[]})
  expect(await f.realCapabilities()).toMatchObject({camera: true, connected: true, simultaneousAudioVideo: true})
  expect(states()).toHaveLength(1); expect(states().at(-1)?.reasons).toEqual([])
  await f.realCapabilities(); expect(states()).toHaveLength(1)
  f.caps.camera = false
  expect(await f.realCapabilities()).toMatchObject({camera: false})
  expect(states().at(-1)).toMatchObject({hostCameraGrant: true, sdkCameraPermission: false, reasons: ["sdk_camera_denied"]})
  f.failHostPermission("PERMISSION_DENIED")
  expect(await f.realCapabilities()).toMatchObject({camera: false})
  expect(states().at(-1)).toMatchObject({hostCameraGrant: false, sdkCameraPermission: null, reasons: ["host_camera_denied"]})
  f.failHostPermission("ISOLATED_FAILURE")
  expect(await f.realCapabilities()).toMatchObject({camera: false})
  expect(states().at(-1)?.reasons).toEqual(["host_camera_probe_failed"])
  f.failHostPermission(); f.caps.camera = true
  f.deferPermission(Promise.reject(Error("secret/native/path")))
  expect(await f.realCapabilities()).toMatchObject({camera: false})
  expect(states().at(-1)).toMatchObject({hostCameraGrant: true, sdkCameraPermission: null, reasons: ["sdk_camera_probe_failed"]})
  f.caps.connected = false
  expect(await f.realCapabilities()).toMatchObject({camera: false, connected: false})
  expect(states().at(-1)).toMatchObject({hostCameraGrant: true, sdkCameraPermission: true, connected: false, reasons: ["dat_device_unavailable"]})
  f.caps.connected = true; f.caps.simultaneousAudioVideo = false
  // A stale camera-failure flag cannot change the actual DAT parallel capability.
  expect(await f.realCapabilities()).toMatchObject({camera: true, simultaneousAudioVideo: true})
  expect(states().at(-1)?.reasons).toEqual([])
  f.removeSelectedDevice()
  expect(await f.realCapabilities()).toMatchObject({camera: false, connected: false, simultaneousAudioVideo: false})
  expect(states().at(-1)?.reasons).toEqual(["selected_device_missing"])
  expect(JSON.stringify(f.logs)).not.toContain("private/path"); expect(JSON.stringify(f.logs)).not.toContain("secret/native/path")
  expect(f.order).not.toContain("camera_warm"); expect(f.order).not.toContain("bus_capture")
  expect(f.order).not.toContain("voice_pause")
})

test("slow permission preflight uses the original look deadline without a separate input recovery budget", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const preflight = deferred<Caps>(); f.bridge.capabilities = () => preflight.promise
  const capture = deferred<Photo>(); f.deferPhoto(capture.promise)
  const result = f.bridge.look().catch(error => error)
  await f.advance(GLASS_LOOK_TIMING.workMs - 500); preflight.resolve({...f.caps}); await flush()
  expect(f.order).toContain("bus_capture")
  await f.advance(500)
  expect(await result).toMatchObject({code: "LOOK_WORK_DEADLINE"})
  expect(f.order).not.toContain("exclusive_cancel"); expect(f.order).not.toContain("voice_resume")
  capture.resolve(f.photo("late-shared")); await flush()
  expectSharedIntact(f); expect(f.timers.size).toBe(0)
})

test("look reuses the already captured frame when it is <= 1 s old", async () => {
  const f = fixture(); await f.warm(); await f.advance(900)
  const result = f.bridge.look(); let delivered: LookResult | undefined
  void result.then(value => {delivered = value}); await flush()
  expect(delivered?.data).toBe("bus-1"); expect(f.captures()).toBe(1); expectSharedIntact(f)
})

test("look takes a frame immediately when cached frame is > 1 s old, without a periodic tick", async () => {
  const f = fixture(); await f.warm(); await f.advance(1001)
  const result = f.bridge.look(); let delivered: LookResult | undefined
  void result.then(value => {delivered = value}); await flush()
  expect(delivered?.data).toBe("bus-2"); expect(f.captures()).toBe(2); expectSharedIntact(f)
})


test("global pause aborts an in-flight look and rejects new look without capturing", async () => {
  const f = fixture()
  const permission = deferred<Caps>()
  f.bridge.capabilities = () => permission.promise
  const pending = f.bridge.look()
  const rejection = pending.catch(error => error)
  f.bridge.setSuspended(true)
  expect(await rejection).toMatchObject({message: "OPERATION_CANCELLED"})
  await expect(f.bridge.look()).rejects.toThrow("AIOS_PAUSED")
  permission.resolve(f.caps)
  await flush()
  expect(f.captures()).toBe(0)
  expect(f.owners.get("voice")).toBe(false)
  f.bridge.close()
})

test("late source capabilities cannot acquire microphone after pause and explicit resume", async () => {
  const f = fixture()
  const permission = deferred<Caps>()
  f.bridge.capabilities = () => permission.promise
  const pending = f.bridge.source({input_kind: "media", observation_policy: {audio: {source_enabled: true}}})
  const rejection = pending.catch(error => error)
  f.bridge.setSuspended(true)
  f.bridge.setSuspended(false)
  permission.resolve(f.caps)
  expect(await rejection).toMatchObject({message: "OPERATION_CANCELLED"})
  expect([...f.owners].some(([owner, enabled]) => owner.startsWith("aios.runtime.preflight") && enabled)).toBe(false)
  f.bridge.close()
})

test("account reconnect while paused retains credentials without acquiring microphone", async () => {
  const f = fixture()
  f.setControllerOnline()
  f.bridge.setSuspended(true)
  f.bridge.connect({baseUrl: "http://isolated", token: "next"})
  await expect(f.bridge.look()).rejects.toThrow("AIOS_PAUSED")
  expect(f.bridge.credentials).toEqual({baseUrl: "http://isolated", token: "next"})
  expect(f.order).not.toContain("voice_resume")
  expect(f.timers.size).toBe(0)
  expect(f.ticketRequests()).toBe(0)
  f.bridge.close()
})
