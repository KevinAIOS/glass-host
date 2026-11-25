// Native mocks: run in a separate Bun process from hardware/voice tests.
import {expect, mock, test} from "bun:test"
import {acceptAiosRunState, getAiosRunState} from "./aios-run-state"
mock.module("react-native", () => ({Platform: {OS: "android"}}))
const stops: string[] = []
const confirmations: Array<string | null> = []
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {
  awaitAiosNativePause: async () => {stops.push("native")},
  completeAiosPause: (_generation: number, error: string | null) => {confirmations.push(error)},
}}))
mock.module("../../modules/engine/src/utils/timers", () => ({BgTimer: {setTimeout, clearTimeout}}))
mock.module("./runtime-host", () => ({runtimeWorkbench: {
  setSuspended: () => {stops.push("runtime")}, restore: async () => {stops.push("restore")}, shutdown: () => {}, reportError: () => {},
}, runtimeVoice: {setSuspended: async () => {stops.push("voice")}, stop: async () => {}}}))
mock.module("./meta-native", () => ({metaNative: {suspendForAiosPause: async () => {stops.push("camera")}}}))
const {attachAiosRuntimeControl} = await import("./aios-runtime-control")
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
test("all local stops begin before a pending module finishes, and confirmation waits", async () => {
  acceptAiosRunState({paused: true, generation: getAiosRunState().generation + 1, phase: "pausing"})
  let finish!: () => void
  const detach = attachAiosRuntimeControl({stop: () => {stops.push("host"); return new Promise<void>(resolve => {finish = resolve})}, start: async () => {}})
  expect(stops).toEqual(["runtime", "voice", "host", "native", "camera"])
  expect(confirmations).toHaveLength(0)
  finish(); await tick()
  expect(confirmations).toEqual([null])
  detach()
})
test("a failing stop never confirms successful pause, other stops still execute", async () => {
  stops.length = 0; confirmations.length = 0
  acceptAiosRunState({paused: true, generation: getAiosRunState().generation + 1, phase: "pausing"})
  const detach = attachAiosRuntimeControl({stop: () => {throw new Error("local failure")}, start: async () => {}})
  await tick()
  expect(stops).toContain("camera")
  expect(confirmations[0]).toContain("local failure")
  detach()
})

test("conversation restoration does not wait for miniapp startup", async () => {
  stops.length = 0
  acceptAiosRunState({paused: false, generation: getAiosRunState().generation + 1, phase: "running", hasPaused: true})
  let finish!: () => void
  let restoresTasks: boolean | undefined
  const detach = attachAiosRuntimeControl({stop: async () => {}, start: restore => {restoresTasks = restore; return new Promise<void>(resolve => {finish = resolve})}})
  await tick()
  expect(stops).toContain("restore")
  expect(restoresTasks).toBe(false)
  finish(); await tick(); detach()
})


test("cold persisted pause confirms stop without starting any host or conversation", async () => {
  stops.length = 0; confirmations.length = 0
  acceptAiosRunState({paused: true, generation: getAiosRunState().generation + 1, phase: "pausing", hasPaused: true})
  let starts = 0
  const detach = attachAiosRuntimeControl({stop: async () => {}, start: async () => {starts++}})
  await tick()
  expect(starts).toBe(0)
  expect(stops).not.toContain("restore")
  expect(confirmations).toEqual([null])
  detach()
})
