import {URL} from "node:url"
import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"
import {GLASS_LOOK_TIMING} from "../../../aios/packages/glass-contract/src/look-timing"
import {PerceptionBus, type PerceptionFrame} from "./perception/bus"
import {runRuntimeLook, RuntimeLookError} from "./runtime-look"

const flush = async () => {for (let i = 0; i < 50; i++) await Promise.resolve()}
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(ok => {resolve = ok})
  return {promise, resolve}
}
type TimerKind = "js" | "background"
type Timer = {kind: TimerKind; at: number; every?: number; fn: () => void}
type Bridge = {credentials: unknown; epoch: number; socket: Socket | null; open(epoch: number): Promise<void>; close(): void;
  connect(credentials: {baseUrl: string; token: string}): void; recoverSystemPerception(epoch: number): Promise<void>;
  look(signal?: AbortSignal, timeoutMs?: number): Promise<unknown>; capabilities(): Promise<unknown>}
type Socket = {readyState: number; onopen?: () => void; close(): void}

// Run the production bridge and Bus with a clock that freezes ordinary JS timers in
// background. Native ports, WebSocket, Hub authorization and photo bytes are isolated.
function fixture(firstTimerId = 1) {
  let time = 0, id = firstTimerId - 1, background = false, photoPending: Promise<PerceptionFrame> | undefined, sourceChecks = 0, starts = 0
  let nextGatewayFailure: Error | undefined
  type Lease = {lease_id: string; expires_in_ms: number}
  let lease: Lease | null = {lease_id: "isolated-lease", expires_in_ms: 45_000}, nextSource: Promise<Lease | null> | undefined
  const timers = new Map<number, Timer>(), intervalCallbacks: Array<{kind: TimerKind; fn: () => void}> = []
  const cleared: Array<{kind: TimerKind; interval: boolean}> = [], sockets: Socket[] = [], errors: unknown[] = []
  const sent: Array<{at: number; value: {type: string}}> = []
  const logs: Array<{label: string; value: unknown}> = []
  const schedule = (kind: TimerKind, fn: () => void, ms: number, interval = false) => {
    const timer = ++id
    timers.set(timer, {kind, fn, at: time + ms, ...(interval ? {every: ms} : {})})
    if (interval) intervalCallbacks.push({kind, fn})
    return timer
  }
  const clear = (kind: TimerKind, timer: number, interval: boolean) => {
    const value = timers.get(timer)
    if (!value) return
    expect(value.kind).toBe(kind); expect(value.every !== undefined).toBe(interval)
    cleared.push({kind, interval}); timers.delete(timer)
  }
  const bus = new PerceptionBus({now: () => time, microphone() {}, videoWanted() {}, error: error => errors.push(error),
    capture: async () => photoPending ?? {data: "isolated-frame", mimeType: "image/jpeg", deviceId: "isolated-meta", monotonicMs: time, captureLowerBoundMs: time}})
  class Perception {
    wantsAudio() {return false}
    pause() {bus.pause()}
    resume() {bus.resume()}
    close() {bus.close()}
    has() {return false}
  }
  const host = {bus, frames: {setWanted() {}}, attachUplink: () => () => {}, experiences: {
    backend: {source: async () => {sourceChecks++; const pending = nextSource; nextSource = undefined; return pending ?? lease}, currentSource: () => lease},
    request: async (_path: string, _method: string, body: {watch?: boolean}, signal?: AbortSignal) => {
      if (!body.watch) {starts++; return {needed: false}}
      return new Promise<never>((_, reject) => {
        const abort = () => reject(Error("OPERATION_CANCELLED"))
        if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, {once: true})
      })
    },
  }}
  class FakeSocket {
    static OPEN = 1
    readyState = 0
    onopen?: () => void
    onclose?: () => void
    constructor(_url: string) {sockets.push(this)}
    send(body: string) {sent.push({at: time, value: JSON.parse(body)})}
    close() {if (this.readyState === 3) return; this.readyState = 3; this.onclose?.()}
  }
  const source = ts.createSourceFile("bridge.ts", readFileSync(new URL("./runtime-device-bridge.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true)
  const code = source.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(source)).join("\n")
    .replace("export class RuntimeDeviceBridge", "class RuntimeDeviceBridge")
  const compiled = ts.transpileModule(code, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}}).outputText
  const bindings = {isX3Selected: () => false, RuntimePerception: Perception, perceptionHost: () => host, WebSocket: FakeSocket,
    performance: {now: () => time}, isMetaSelected: () => true, mediaId: () => String(++id), GLASS_LOOK_TIMING, runRuntimeLook, RuntimeLookError,
    micStateCoordinator: {setOwnerRequirements() {}}, RUNTIME_VOICE_MIC_OWNER: "voice", BluetoothSdk: {resetRuntimeFrameComparison() {}},
    setInterval: (fn: () => void, ms: number) => schedule("js", fn, ms, true), clearInterval: (timer: number) => clear("js", timer, true),
    setTimeout: (fn: () => void, ms: number) => schedule("js", fn, ms), clearTimeout: (timer: number) => clear("js", timer, false),
    BgTimer: {setInterval: (fn: () => void, ms: number) => schedule("background", fn, ms, true), clearInterval: (timer: number) => clear("background", timer, true),
      setTimeout: (fn: () => void, ms: number) => schedule("background", fn, ms), clearTimeout: (timer: number) => clear("background", timer, false)},
    HttpDataProvider: class {}, appDataSessions: {configure() {}}, console: {info: (label: string, value: unknown) => logs.push({label, value})},
  }
  const BridgeClass = new Function(...Object.keys(bindings), compiled + "return RuntimeDeviceBridge;")(...Object.values(bindings)) as new(controller: unknown, voice: unknown) => Bridge
  const bridge = new BridgeClass({gateway: async () => {const failure = nextGatewayFailure; nextGatewayFailure = undefined; if (failure) throw failure; return {ticket: "isolated"}}, getSnapshot: () => ({activities: {}, connection: "online"}),
    reportError: (error: unknown) => errors.push(error)}, {isActive: () => false, pause() {}, stop: async () => {}})
  bridge.credentials = {baseUrl: "http://isolated.invalid", token: "isolated"}
  bridge.capabilities = async () => ({deviceId: "isolated-meta", connected: true, camera: true, simultaneousAudioVideo: true})
  const finishOpen = async () => {const socket = sockets.at(-1)!; socket.readyState = 1; socket.onopen?.(); await flush()}
  const open = async () => {await bridge.open(bridge.epoch); await finishOpen()}
  const advance = async (ms: number) => {
    const target = time + ms; await flush()
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= target && (!background || timer.kind === "background"))
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      time = Math.max(time, next[1].at)
      if (next[1].every === undefined) timers.delete(next[0]); else next[1].at = time + next[1].every
      next[1].fn(); await flush()
    }
    time = target; await flush()
  }
  return {bridge, bus, timers, sockets, sent, errors, logs, cleared, intervalCallbacks, open, finishOpen, advance,
    background: () => {background = true}, sourceChecks: () => sourceChecks,
    setSource: (value: Lease | null) => {lease = value}, deferSource: (value: Promise<Lease | null>) => {nextSource = value}, starts: () => starts,
    failGateway: () => {nextGatewayFailure = Error("isolated-ticket-failure")},
    heartbeatTimes: () => sent.filter(value => value.value.type === "heartbeat").map(value => value.at),
    deferPhoto: (promise: Promise<PerceptionFrame>) => {photoPending = promise},
  }
}

test("background freezes JS intervals but device heartbeat continues every ten seconds", async () => {
  const f = fixture(); await f.open(); f.background()
  await f.advance(60_000)
  expect(f.heartbeatTimes()).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000])
  expect(f.sourceChecks()).toBe(7)
  expect(f.intervalCallbacks.map(timer => timer.kind)).toEqual(["background"])
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("an established source becoming null reconnects once through the existing authenticated device socket in background", async () => {
  const f = fixture(); await f.open(); f.setSource(null); f.background()
  await f.advance(10_000)
  expect(f.sockets[0].readyState).toBe(3)
  expect(f.logs).toContainEqual({label: "AIOS_PERCEPTION_SOURCE_RECOVERY", value: {reason: "previous_source_lost", consecutiveEmpty: 1}})
  await f.advance(1999); expect(f.sockets).toHaveLength(1)
  await f.advance(1); expect(f.sockets).toHaveLength(2)
  f.setSource({lease_id: "isolated-restored", expires_in_ms: 45_000}); await f.finishOpen()
  expect(f.starts()).toBe(2); expect(f.sockets[1].readyState).toBe(1)
  expect(JSON.stringify(f.logs)).not.toContain("isolated-restored")
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("the initial source-registration race gets a second probe before reconnecting", async () => {
  const f = fixture(); f.setSource(null); await f.open()
  expect(f.sockets[0].readyState).toBe(1); expect(f.starts()).toBe(0)
  f.setSource({lease_id: "isolated-late-registration", expires_in_ms: 45_000})
  f.background(); await f.advance(10_000)
  expect(f.sockets).toHaveLength(1); expect(f.sockets[0].readyState).toBe(1)
  expect(f.starts()).toBe(1)
  expect(f.logs.some(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toBe(false)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("two initial null sources allow only one reconnect for the same credentials until a valid source is proven", async () => {
  const f = fixture(); f.setSource(null); await f.open(); f.background()
  await f.advance(10_000)
  expect(f.sockets[0].readyState).toBe(3)
  expect(f.logs).toContainEqual({label: "AIOS_PERCEPTION_SOURCE_RECOVERY", value: {reason: "initial_source_missing", consecutiveEmpty: 2}})
  await f.advance(2000); expect(f.sockets).toHaveLength(2); await f.finishOpen()
  await f.advance(60_000)
  expect(f.sockets).toHaveLength(2); expect(f.sockets[1].readyState).toBe(1)
  expect(f.logs.filter(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toHaveLength(1)
  expect(f.starts()).toBe(0)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("proving a restored source permits one later recovery episode without ignoring Hub needed=false", async () => {
  const f = fixture(); await f.open(); f.setSource(null); f.background(); await f.advance(12_000)
  f.setSource({lease_id: "isolated-new-lease", expires_in_ms: 45_000}); await f.finishOpen()
  await f.advance(10_000); expect(f.sockets).toHaveLength(2); expect(f.sockets[1].readyState).toBe(1)
  expect(f.bus.ids()).toEqual([])
  f.setSource(null); await f.advance(10_000)
  expect(f.sockets[1].readyState).toBe(3)
  expect(f.logs.filter(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toHaveLength(2)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("HTTP failure is not an authoritative null source and cannot consume the reconnect budget", async () => {
  const f = fixture(); await f.open()
  f.deferSource(Promise.reject(Error("isolated-http-failure"))); f.background(); await f.advance(10_000)
  expect(f.sockets[0].readyState).toBe(1); expect(f.errors).toHaveLength(1)
  expect(f.logs.some(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toBe(false)
  f.setSource(null); await f.advance(10_000)
  expect(f.sockets[0].readyState).toBe(3)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("an HTTP error interrupts the initial pair of null probes instead of turning into an empty source", async () => {
  const f = fixture(); f.setSource(null); await f.open(); f.background()
  f.deferSource(Promise.reject(Error("isolated-http-failure"))); await f.advance(10_000)
  await f.advance(10_000); expect(f.sockets[0].readyState).toBe(1)
  await f.advance(10_000); expect(f.sockets[0].readyState).toBe(3)
  expect(f.logs).toContainEqual({label: "AIOS_PERCEPTION_SOURCE_RECOVERY", value: {reason: "initial_source_missing", consecutiveEmpty: 2}})
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("reconnecting unchanged credentials cannot refresh the consumed empty-source budget", async () => {
  const f = fixture(); f.setSource(null); await f.open(); f.background(); await f.advance(12_000); await f.finishOpen()
  f.bridge.connect({baseUrl: "http://isolated.invalid", token: "isolated"}); await flush(); await f.finishOpen()
  await f.advance(30_000)
  expect(f.sockets).toHaveLength(3); expect(f.sockets[2].readyState).toBe(1)
  expect(f.logs.filter(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toHaveLength(1)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("a cancelled reconnect callback from old credentials cannot open another socket", async () => {
  const f = fixture(); await f.open(); f.setSource(null); f.background(); await f.advance(10_000)
  const retry = [...f.timers.values()].find(timer => timer.every === undefined && timer.kind === "background")!
  expect(retry).toBeDefined()
  f.setSource({lease_id: "isolated-new", expires_in_ms: 45_000})
  f.bridge.connect({baseUrl: "http://isolated-new.invalid", token: "isolated-new"}); await flush(); await f.finishOpen()
  const count = f.sockets.length; retry.fn(); await flush()
  expect(f.sockets).toHaveLength(count)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("closing the connector after missing source cancels its scheduled background reconnect", async () => {
  const f = fixture(); await f.open(); f.setSource(null); f.background(); await f.advance(10_000)
  expect(f.sockets[0].readyState).toBe(3); expect(f.timers.size).toBe(1)
  f.bridge.close(); await f.advance(60_000)
  expect(f.sockets).toHaveLength(1); expect(f.timers.size).toBe(0)
})

test("native heartbeat and retry timer handle zero are both cleared on connector close", async () => {
  const heartbeat = fixture(0); await heartbeat.open()
  expect(heartbeat.timers.has(0)).toBe(true); heartbeat.bridge.close(); await flush()
  expect(heartbeat.timers.size).toBe(0)
  const retry = fixture(0); retry.failGateway(); await retry.bridge.open(retry.bridge.epoch)
  expect(retry.timers.has(0)).toBe(true); retry.bridge.close(); retry.background(); await retry.advance(60_000)
  expect(retry.timers.size).toBe(0); expect(retry.sockets).toEqual([])
})

test("a late null reply from old credentials cannot close or block the new connector", async () => {
  const f = fixture(), source = deferred<{lease_id: string; expires_in_ms: number} | null>(); await f.open()
  f.deferSource(source.promise); const oldEpoch = f.bridge.epoch
  const pending = f.bridge.recoverSystemPerception(oldEpoch); await flush()
  f.bridge.connect({baseUrl: "http://isolated-new.invalid", token: "isolated-new"}); await flush(); await f.finishOpen()
  expect(f.bridge.epoch).toBe(oldEpoch + 1)
  expect(f.sourceChecks()).toBe(3)
  source.resolve(null); await pending; await flush()
  expect(f.sockets[1].readyState).toBe(1)
  expect(f.logs.some(value => value.label === "AIOS_PERCEPTION_SOURCE_RECOVERY")).toBe(false)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("a background look deadline ends only the look; socket close clears the native heartbeat", async () => {
  const f = fixture(), photo = deferred<PerceptionFrame>(); await f.open(); f.deferPhoto(photo.promise); f.background()
  const result = f.bridge.look(undefined, 1200).catch(error => error)
  await f.advance(1200)
  expect(await result).toMatchObject({code: "LOOK_WORK_DEADLINE"}); expect(f.bus.ids()).toEqual([])
  await f.advance(28_800); expect(f.heartbeatTimes()).toEqual([10_000, 20_000, 30_000])
  f.sockets[0].close(); await flush()
  expect(f.cleared).toContainEqual({kind: "background", interval: true})
  const count = f.sent.length; await f.advance(60_000); expect(f.sent).toHaveLength(count)
  expect([...f.timers.values()].some(timer => timer.kind === "background")).toBe(false)
  photo.resolve({data: "late-photo", mimeType: "image/jpeg", deviceId: "isolated-meta", monotonicMs: 0, captureLowerBoundMs: 0}); await flush()
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})

test("explicit connector close cancels pending look and clears all native heartbeat timers", async () => {
  const f = fixture(), photo = deferred<PerceptionFrame>(); await f.open(); f.deferPhoto(photo.promise)
  const result = f.bridge.look().catch(error => error); await flush()
  f.bridge.close(); expect(await result).toMatchObject({code: "OPERATION_CANCELLED"})
  f.background(); const count = f.sent.length; await f.advance(60_000)
  expect(f.sent).toHaveLength(count); expect(f.timers.size).toBe(0)
  expect(f.cleared).toContainEqual({kind: "background", interval: true})
  photo.resolve({data: "late-photo", mimeType: "image/jpeg", deviceId: "isolated-meta", monotonicMs: 0, captureLowerBoundMs: 0}); await flush()
  expect(f.timers.size).toBe(0)
})

test("an already queued heartbeat from an old socket cannot write to a reconnected socket", async () => {
  const f = fixture(); await f.open(); const stale = f.intervalCallbacks[0].fn
  f.sockets[0].close(); await flush(); await f.open()
  const count = f.sent.length, checks = f.sourceChecks(); stale(); await flush()
  expect(f.sent).toHaveLength(count); expect(f.sourceChecks()).toBe(checks)
  f.bridge.close(); await flush(); expect(f.timers.size).toBe(0)
})
