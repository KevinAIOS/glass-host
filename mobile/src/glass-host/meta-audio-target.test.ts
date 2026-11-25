import {expect, test} from "bun:test"
import {glassesAudioTarget} from "./meta-audio-target"

const device = (over: Partial<{id: string; name: string; available: boolean}> = {}) =>
  ({id: "g1", name: "RB Meta 01H6", available: true, firmware: "", compatibility: "", ...over})

test("a connected DAT device names the audio target and is remembered", () => {
  expect(glassesAudioTarget({selected: "g1", devices: [device()]}, "g1", null))
    .toEqual({name: "RB Meta 01H6", remember: {id: "g1", name: "RB Meta 01H6"}})
})

test("DAT link lost: keep the name last confirmed for the same glasses", () => {
  const remembered = {id: "g1", name: "RB Meta 01H6"}
  expect(glassesAudioTarget({selected: null, devices: []}, "g1", remembered).name).toBe("RB Meta 01H6")
  expect(glassesAudioTarget({selected: "g1", devices: [device({available: false, name: "Ray-Ban Meta"})]}, "g1", remembered).name)
    .toBe("RB Meta 01H6")
})

test("a remembered name never carries over to other glasses", () => {
  const remembered = {id: "g1", name: "RB Meta 01H6"}
  expect(glassesAudioTarget({selected: "g2", devices: []}, "g2", remembered).name).toBeNull()
  expect(glassesAudioTarget({selected: null, devices: []}, null, remembered).name).toBeNull()
})
