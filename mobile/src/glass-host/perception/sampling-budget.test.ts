import {expect, test} from "bun:test"
import {dueAtFrame, period, ruleFromFps, ruleFromObservationPolicy, wantsFrame, withBoost} from "./sampling"
import {clampVideo, missingContractPermissions, powerState} from "./budget"

const quiet = {speaking: false, lastSpeech: -Infinity}

test("fps becomes an interval rule with the same floor", () => {
  expect(ruleFromFps(2)).toEqual({interval_ms: 500, min_period_ms: 500})
  expect(ruleFromFps(24)).toEqual({interval_ms: 42, min_period_ms: 42})
})

test("observation policies map onto the three rule kinds with the Runtime defaults", () => {
  expect(ruleFromObservationPolicy({visual: {source_enabled: true, interval_rule: {enabled: true}}})).toEqual({min_period_ms: 250, interval_ms: 1000})
  expect(ruleFromObservationPolicy({visual: {source_enabled: true, change_rule: {enabled: true}}})).toEqual({min_period_ms: 250, on_change: {min_interval_ms: 1000, threshold: 0.1}})
  expect(ruleFromObservationPolicy({conditional: {enabled: true, speech_visual_boost: {enabled: true, active_interval_ms: 300}}})).toEqual({min_period_ms: 250, on_speech: {active_interval_ms: 300, post_speech_hold_ms: 0}})
  expect(ruleFromObservationPolicy({conditional: {enabled: false, speech_visual_boost: {enabled: true}}})).toEqual({min_period_ms: 250})
})

test("wantsFrame, period and dueAtFrame agree with the legacy Runtime checks", () => {
  const rule = {interval_ms: 1000, on_change: {min_interval_ms: 500, threshold: 0.4}, min_period_ms: 250}
  const clock = {lastVisual: 1000, nextVisual: 1500}
  expect(wantsFrame(rule, clock, quiet, 1400)).toBe(false)
  expect(wantsFrame(rule, clock, quiet, 1500)).toBe(true)
  expect(period(rule, quiet, 1500)).toBe(500)
  expect(period({interval_ms: 100}, quiet, 0)).toBe(250)
  expect(dueAtFrame(rule, clock, quiet, {monotonicMs: 1600, frameDiff: 0.1})).toBe(false)
  expect(dueAtFrame(rule, clock, quiet, {monotonicMs: 1600, frameDiff: 0.5})).toBe(true)
  expect(dueAtFrame(rule, clock, quiet, {monotonicMs: 2000})).toBe(true)
})

test("boost overrides the interval only until its deadline", () => {
  const rule = {interval_ms: 1000, min_period_ms: 250}
  expect(withBoost(rule, {intervalMs: 100, until: 2000}, 1500)).toEqual({interval_ms: 100, min_period_ms: 100})
  expect(withBoost(rule, {intervalMs: 100, until: 2000}, 2000)).toEqual(rule)
})

test("video budget clamps to subscriber kind, device and power state and explains itself", () => {
  const device = {fps: 24 as const, max_resolution: "540p" as const}
  expect(clampVideo({fps: 2, max_resolution: "540p"}, {kind: "miniapp", device})).toEqual({fps: 2, max_resolution: "540p", keep_latest: 1, adjustments: []})
  const clamped = clampVideo({fps: 30, max_resolution: "720p", keep_latest: 20}, {kind: "miniapp", device, power: "reduced"})
  // miniapp ceiling 15 -> device keeps 15 -> low battery halves to 7; 720p -> device 540p
  expect(clamped.fps).toBe(7); expect(clamped.max_resolution).toBe("540p"); expect(clamped.keep_latest).toBe(8)
  expect(clamped.adjustments.length).toBeGreaterThanOrEqual(3)
  expect(clampVideo({fps: 15, max_resolution: "720p"}, {kind: "system", device: {fps: 24, max_resolution: "720p"}})).toMatchObject({fps: 15, max_resolution: "720p"})
  expect(clampVideo({fps: 15}, {kind: "system", device: {fps: 7, max_resolution: "360p"}})).toMatchObject({fps: 7, max_resolution: "360p"})
  expect(powerState(null)).toBe("normal"); expect(powerState(19)).toBe("reduced"); expect(powerState(7)).toBe("suspended")
})

test("contract permissions map onto manifest permissions; unknown ones are never granted", () => {
  expect(missingContractPermissions(["aios.permission.camera", "aios.permission.status"], ["CAMERA"])).toEqual([])
  expect(missingContractPermissions(["aios.permission.location", "aios.permission.phone_state"], ["camera"])).toEqual(["aios.permission.location", "aios.permission.phone_state"])
  expect(missingContractPermissions(["aios.permission.location_coarse"], ["LOCATION"])).toEqual([])
})

test("a short Hub interval lowers the sampling floor, never below 100 ms", () => {
  expect(ruleFromObservationPolicy({visual: {interval_rule: {enabled: true, interval_ms: 142}}})).toMatchObject({interval_ms: 142, min_period_ms: 142})
  expect(ruleFromObservationPolicy({visual: {interval_rule: {enabled: true, interval_ms: 50}}})).toMatchObject({min_period_ms: 100})
  expect(ruleFromObservationPolicy({visual: {interval_rule: {enabled: true, interval_ms: 3000}}})).toMatchObject({min_period_ms: 250})
})
