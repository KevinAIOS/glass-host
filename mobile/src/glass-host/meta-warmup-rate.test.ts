import {expect, test} from "bun:test"
import {warmupMetaWithRate} from "./meta-warmup-rate"

test("old native fallback warms normally without claiming an actual FPS", async () => {
  const calls: unknown[] = []
  const result = await warmupMetaWithRate({warmup: async (...args) => {calls.push(args)}}, "guardian", 60000, 4)
  expect(calls).toEqual([["guardian", 60000]])
  expect(result).toEqual({requested_fps: 4, actual_fps: null, reused: null, supported: false})
})

test("new native reports its actual SDK rate, including a reused stream that cannot upgrade", async () => {
  for (const actual of [2, 7]) {
    const calls: unknown[] = []
    const result = await warmupMetaWithRate({warmup: async () => {throw new Error("wrong path")},
      warmupWithFps: async (...args) => {calls.push(args); return {requested_fps: 4, actual_fps: actual, reused: actual === 2}}}, "guardian", 60000, 4)
    expect(calls).toEqual([["guardian", 60000, 4]])
    expect(result.actual_fps).toBe(actual)
    expect(result.reused).toBe(actual === 2)
  }
})

test("omitted FPS preserves the 2 FPS ordinary default", async () => {
  const calls: number[] = []
  await warmupMetaWithRate({warmup: async () => {}, warmupWithFps: async (_owner, _ms, fps) => {
    calls.push(fps); return {requested_fps: fps, actual_fps: fps, reused: false}
  }}, "look", 1000)
  expect(calls).toEqual([2])
})
