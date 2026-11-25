import {afterEach, beforeEach, expect, mock, test} from "bun:test"
import {configure, resetForTests} from "../../runtime/bootstrap"

const nativeOutput = mock((_event: Record<string, unknown>) => {})
const nativeClear = mock(() => {})
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {displayEvent: nativeOutput, clearDisplay: nativeClear}}))
const {outputDeviceDisplay, clearDeviceDisplay} = await import("../DeviceDisplayOutput")
afterEach(resetForTests)
const auth = {getSubjectToken: async () => ({token: "test", type: "test"})}
beforeEach(() => {resetForTests(); nativeOutput.mockClear(); nativeClear.mockClear()})

test("default preserves displayEvent including legacy clear and native clearDisplay", async () => {
  const frame = {view: "main", scene: {elements: []}}
  const clear = {view: "main", layout: {layoutType: "clear_view"}}
  await outputDeviceDisplay(frame)
  await outputDeviceDisplay(clear)
  await clearDeviceDisplay()
  expect(nativeOutput.mock.calls).toEqual([[frame], [clear]])
  expect(nativeClear).toHaveBeenCalledTimes(1)
})

test("override routes scene/legacy and both clear paths exclusively to selected device", async () => {
  const output = mock((_event: Record<string, unknown>) => {})
  const clear = mock((_view: string) => {})
  configure({auth, config: {deviceDisplay: {output, clear}}})
  const frame = {view: "main", scene: {appId: "test", sceneEpoch: 3, elements: []}}
  const legacy = {view: "main", layout: {layoutType: "text_wall", text: "hello"}}
  await outputDeviceDisplay(frame)
  await outputDeviceDisplay(legacy)
  await outputDeviceDisplay({view: "dashboard", layout: {layoutType: "clear_view"}})
  await clearDeviceDisplay()
  expect(output.mock.calls).toEqual([[frame], [legacy]])
  expect(clear.mock.calls).toEqual([["dashboard"], ["main"]])
  expect(nativeOutput).not.toHaveBeenCalled()
  expect(nativeClear).not.toHaveBeenCalled()
})

test("caller waits for device acceptance without adding a queue", async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => {finish = resolve})
  configure({auth, config: {deviceDisplay: {output: () => pending, clear: () => {}}}})
  let delivered = false
  const delivery = outputDeviceDisplay({}).then(() => {delivered = true})
  await Promise.resolve()
  expect(delivered).toBe(false)
  finish(); await delivery
  expect(delivered).toBe(true)
})

test("sync output throw and async clear rejection propagate without fallback", async () => {
  const failure = new Error("device disconnected")
  configure({auth, config: {deviceDisplay: {
    output: () => {throw failure}, clear: async () => {throw failure},
  }}})
  await expect(outputDeviceDisplay({})).rejects.toBe(failure)
  await expect(clearDeviceDisplay()).rejects.toBe(failure)
  await expect(outputDeviceDisplay({layout: {layoutType: "clear_view"}})).rejects.toBe(failure)
  expect(nativeOutput).not.toHaveBeenCalled()
  expect(nativeClear).not.toHaveBeenCalled()
})
