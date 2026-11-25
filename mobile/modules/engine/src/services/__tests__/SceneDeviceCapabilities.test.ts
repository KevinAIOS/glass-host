import {afterEach, beforeEach, expect, mock, test} from "bun:test"
import {configure, resetForTests} from "../../runtime/bootstrap"
import {G1_PROFILE} from "../../utils/display"
import type {Capabilities} from "../../types/hardware"
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {displayEvent: () => {}}}))
mock.module("../DisplayProcessor", () => ({default: {getProfile: () => ({displayWidthPx: 576, displayHeightPx: 288})}}))
mock.module("../../stores/settings", () => ({SETTINGS: {default_wearable: {key: "default_wearable"}}, useSettingsStore: {getState: () => ({getSetting: () => "legacy"})}}))
mock.module("../../stores/glasses", () => ({useGlassesStore: {getState: () => ({deviceModel: "legacy"})}}))
mock.module("../../stores/display", () => ({useDisplayStore: {getState: () => ({setDisplayEvent: () => {}})}}))
mock.module("../../types", () => ({DeviceTypes: {NONE: "none"}, getModelCapabilities: () => ({display: {width: 576, height: 288, canPosition: true}})}))
const {default: renderer} = await import("../SceneRenderer")
afterEach(resetForTests)
const auth = {getSubjectToken: async () => ({token: "test", type: "test"})}
beforeEach(resetForTests)

test("missing or undefined adapter capabilities retain model capabilities", () => {
  expect(renderer.currentCapabilities()?.width).toBe(576)
  configure({auth, config: {deviceCapabilities: () => undefined}})
  expect(renderer.currentCapabilities()?.width).toBe(576)
})

test("actual selected device display overrides model without renaming it", () => {
  configure({auth, config: {deviceCapabilities: () => ({display: {
    width: 640, height: 480, canPosition: true, maxTextElements: 1, maxImageElements: 0,
  }} as Capabilities)}})
  expect(renderer.currentCapabilities()).toMatchObject({width: 640, height: 480, maxTextElements: 1, maxImageElements: 0})
})

test("explicit no-display capability never falls back to remembered glasses", () => {
  configure({auth, config: {deviceCapabilities: () => ({} as Capabilities)}})
  expect(renderer.currentCapabilities()).toBeNull()
})


test("scene uses injected text metrics rather than the legacy processor profile", async () => {
  configure({auth, config: {
    deviceCapabilities: () => ({display: {width: 640, height: 480, canPosition: true}} as Capabilities),
    deviceDisplayProfile: () => ({...G1_PROFILE, id: "external-test", displayWidthPx: 640}),
    deviceDisplay: {output: () => {}, clear: () => {}},
  }})
  // The fallback processor mock intentionally lacks glyph metrics: a scene
  // must use the selected profile to process this text.
  expect(renderer.emitScene("profile-test", "main", [
    {id: "text", type: "text", box: {x: 0, y: 0, w: 640, h: 480}, text: "hello"},
  ]).kind).toBe("scene")
  await renderer.flush()
  expect(renderer._lastFrameForTest("profile-test", "main")[0].text).toBe("hello")
})
