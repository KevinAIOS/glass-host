import {afterEach, beforeEach, expect, mock, test} from "bun:test"
import {configure, resetForTests} from "../../runtime/bootstrap"
import {G1_PROFILE, Z100_PROFILE, type DisplayProfile} from "../../utils/display"
mock.module("../../stores/settings", () => ({useSettingsStore: {getState: () => ({getSetting: () => "Even Realities G1"})}}))
mock.module("../../stores/glasses", () => ({useGlassesStore: {
  getState: () => ({connection: {state: "connected"}, batteryLevel: 80}), subscribe: () => () => {},
}}))
mock.module("../connectionPredicates", () => ({isGlassesConnected: () => true}))
const {DisplayProcessor} = await import("../DisplayProcessor")
afterEach(resetForTests)
const auth = {getSubjectToken: async () => ({token: "test", type: "test"})}
let selected: DisplayProfile | undefined
beforeEach(() => {resetForTests(); DisplayProcessor.resetInstance(); selected = undefined})

test("default retains model metrics", () => {
  const processor = DisplayProcessor.getInstance()
  expect(processor.getProfile()).toBe(G1_PROFILE)
  processor.setDeviceModel("Vuzix Z100")
  expect(processor.getProfile()).toBe(Z100_PROFILE)
})

test("dynamic profile affects actual wrapping then restores original model without reconnect", () => {
  configure({auth, config: {deviceDisplayProfile: () => selected}})
  const processor = DisplayProcessor.getInstance()
  const event = {view: "main", layout: {layoutType: "text_wall", text: "abcdefghijabcdefghijabcdefghij"}} as const
  const original = processor.processDisplayEvent(event)
  selected = {...G1_PROFILE, id: "test-external", displayWidthPx: 48}
  expect(processor.getProfile()).toBe(selected)
  const external = processor.processDisplayEvent(event)
  expect(external._profile).toBe("test-external")
  expect(external.layout?.text).not.toEqual(original.layout?.text)
  expect(processor.getDisplayWidth()).toBe(48)
  selected = undefined
  expect(processor.processDisplayEvent(event)).toEqual(original)
  expect(processor.getProfile()).toBe(G1_PROFILE)
})

test("model changes beneath override are restored when adapter is deselected", () => {
  configure({auth, config: {deviceDisplayProfile: () => selected}})
  const processor = DisplayProcessor.getInstance()
  selected = {...G1_PROFILE, id: "test-external", displayWidthPx: 640}
  processor.setDeviceModel("Vuzix Z100")
  expect(processor.getProfile()).toBe(selected)
  selected = undefined
  expect(processor.getProfile()).toBe(Z100_PROFILE)
})
