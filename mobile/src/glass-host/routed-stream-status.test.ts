import {expect, mock, test} from "bun:test"
import type {MetaMediaController, MediaStatus} from "../../../aios/adapters/meta/media-controller"
import type {StreamStatusUpdate} from "../../modules/engine/src/services/PhoneStreamCoordinatorCore"

mock.module("./meta-services", () => ({isMetaSelected: () => true}))
mock.module("./device-route", () => ({isX3Selected: () => false}))
mock.module("./media-native", () => ({mediaId: () => "public-stream", mediaStore: {}}))
const polls = new Map<number, () => void>()
let timerId = 0
mock.module("../../modules/engine/src/utils/timers", () => ({BgTimer: {
  setInterval: (fn: () => void) => {polls.set(++timerId, fn); return timerId},
  clearInterval: (id: number) => polls.delete(id),
}}))
const {RoutedStreamCoordinator} = await import("./routed-media-coordinators")

function fixture() {
  polls.clear()
  let state: MediaStatus = {state: "idle"}
  let active: {owner: string; key: string} | undefined
  let stops = 0
  const completions = new Map<string, {owner: string; resolve(): void; reject(error: Error): void; promise: Promise<undefined>}>()
  const coordinator = new RoutedStreamCoordinator({}, {sdk: {} as never,
    timers: {setTimeout, clearTimeout, setInterval, clearInterval},
    linkSource: {isConnected: () => true, subscribe: () => () => {}},
  })
  coordinator.media = {
    async start(owner: string, key: string) {
      if (active) throw new Error("CAMERA_BUSY")
      let resolve!: () => void, reject!: (error: Error) => void
      const promise = new Promise<undefined>((yes, no) => {resolve = () => yes(undefined); reject = no})
      void promise.catch(() => {})
      completions.set(key, {owner, resolve, reject, promise})
      active = {owner, key}
      state = {owner, id: `native-${key}`, kind: "stream", state: "streaming"}
      return state
    },
    wait(owner: string, key: string) {
      const done = completions.get(key)
      return done?.owner === owner ? done.promise : Promise.reject(new Error("MEDIA_NOT_OWNED"))
    },
    async stop(owner: string, key?: string) {
      if (active?.owner !== owner || (key && key !== active.key)) throw new Error("MEDIA_NOT_OWNED")
      stops++
      completions.get(active.key)!.resolve()
      active = undefined
      state = {state: "idle"}
    },
    owns: (owner: string, key?: string) => active?.owner === owner && (!key || key === active.key),
    snapshot: () => state,
  } as unknown as MetaMediaController
  const delivered: {owner: string; update: StreamStatusUpdate}[] = []
  coordinator.setStatusSubscriber((owner, update) => delivered.push({owner, update}))
  const flush = async () => {for (let i = 0; i < 20; i++) await Promise.resolve()}
  return {coordinator, delivered, stops: () => stops,
    async start(owner: string, key: string) {return coordinator.startUnmanaged(owner, {streamId: key, streamUrl: "rtmp://test.invalid/live", captureAudio: false})},
    poll() {for (const fn of [...polls.values()]) fn()},
    snapshot(value: MediaStatus) {state = value},
    releaseNative(key: string) {if (active?.key === key) active = undefined},
    async finish(key: string, error?: string | Error) {
      if (active?.key === key) {active = undefined; state = {state: "idle"}}
      const done = completions.get(key)!
      if (error) done.reject(typeof error === "string" ? new Error(error) : error); else done.resolve()
      await flush()
    },
  }
}

test("Meta uses the App status subscriber and independent observers without duplicate delivery", async () => {
  const f = fixture()
  let observed = 0
  const remove = f.coordinator.subscribeStatus(() => {observed++})
  await f.start("local.aios.live", "stream-1")
  expect(f.delivered).toHaveLength(1)
  expect(observed).toBe(1)
  remove()
  await f.coordinator.stop("foreign-app")
  expect(f.stops()).toBe(0)
  expect(f.coordinator.owns("stream-1")).toBe(true)
  f.snapshot({state: "streaming", owner: "foreign-app", kind: "stream"})
  f.poll()
  expect(f.delivered).toHaveLength(1)
  await f.finish("stream-1", "STREAM_RECONNECT_EXHAUSTED")
  expect(f.delivered.at(-1)).toMatchObject({owner: "local.aios.live", update: {streamId: "stream-1", status: "failed", data: {errorDetails: "STREAM_RECONNECT_EXHAUSTED"}}})
  expect(observed).toBe(1)
  expect(polls.size).toBe(0)
})

test("an idle native snapshot waits for the real terminal result instead of swallowing its error", async () => {
  const f = fixture()
  await f.start("local.aios.live", "stream-1")
  f.snapshot({state: "idle"})
  f.poll()
  expect(f.delivered).toHaveLength(1)
  expect(f.coordinator.owns("stream-1")).toBe(true)
  await f.finish("stream-1", "STREAM_RECONNECT_EXHAUSTED")
  expect(f.delivered.map(item => item.update.status)).toEqual(["streaming", "failed"])
  expect(f.coordinator.owns("stream-1")).toBe(false)
  expect(polls.size).toBe(0)
})

test("late completion from an old stream cannot update or clear a newer stream", async () => {
  const f = fixture()
  await f.start("local.aios.live", "old-stream")
  f.snapshot({owner: "local.aios.live", kind: "stream", state: "failed", error: "old failure"})
  f.releaseNative("old-stream")
  f.poll()
  await f.start("another-app", "new-stream")
  const before = f.delivered.length
  await f.finish("old-stream", "late old failure")
  expect(f.delivered).toHaveLength(before)
  expect(f.coordinator.owns("new-stream")).toBe(true)
  expect(polls.size).toBe(1)
  await f.finish("new-stream")
  expect(f.delivered.at(-1)).toMatchObject({owner: "another-app", update: {streamId: "new-stream", status: "stopped"}})
  expect(polls.size).toBe(0)
})

test("late stop cleanup cannot clear a new stream started by the same owner", async () => {
  const f = fixture()
  await f.start("local.aios.live", "old-stream")
  let releaseStop!: () => void
  const stopped = new Promise<void>(resolve => {releaseStop = resolve})
  f.coordinator.media.stop = async () => {await stopped; return undefined}
  const stopping = f.coordinator.stop("local.aios.live")
  await f.finish("old-stream")
  await f.start("local.aios.live", "new-stream")
  const before = f.delivered.length
  releaseStop()
  await stopping
  expect(f.delivered).toHaveLength(before)
  expect(f.coordinator.owns("new-stream")).toBe(true)
  expect(polls.size).toBe(1)
  await f.finish("new-stream")
  expect(polls.size).toBe(0)
})

test("only exact media cancellation completion is a normal stopped state", async () => {
  for (const [error, expected] of [
    [Object.assign(new Error("request ended"), {code: "CANCELLED"}), "stopped"],
    [new Error("CANCELLED"), "stopped"],
    [Object.assign(new Error("CANCELLED"), {code: "OTHER_FAILURE"}), "failed"],
    [new Error("cleanup failed after cancelled request"), "failed"],
  ] as const) {
    const f = fixture()
    await f.start("local.aios.live", "cancel-stream")
    await f.finish("cancel-stream", error)
    expect(f.delivered.at(-1)?.update.status).toBe(expected)
    expect(f.coordinator.owns("cancel-stream")).toBe(false)
    expect(polls.size).toBe(0)
  }
})
