import {afterEach, describe, expect, it} from "bun:test"
import {OWN_VOICE_DBFS, ownVoiceOf} from "./self-gate"
import {selfGateBypassed, setSelfGateBypass, useFlagStore} from "./data/dev-flags"

describe("测试模式：不按音量判断是不是本人", () => {
  afterEach(() => {
    setSelfGateBypass(false)
    useFlagStore(undefined)
  })
  it("off: unchanged, quiet speech on the glasses mic is someone else, the phone mic is unknown", () => {
    expect(ownVoiceOf("glasses_sco", -20, false)).toBe(0.9)
    expect(ownVoiceOf("glasses_sco", OWN_VOICE_DBFS, false)).toBe(0.9)
    expect(ownVoiceOf("glasses_sco", -60, false)).toBe(0.2)
    expect(ownVoiceOf("glasses_sco", undefined, false)).toBeNull()
    expect(ownVoiceOf("phone", -60, false)).toBeNull()
  })
  it("on: every utterance is the wearer's own, never below 0.5", () => {
    for (const [route, dbfs] of [["glasses_sco", -60], ["glasses_sco", undefined], ["phone", -80], [undefined, NaN]] as const)
      expect(ownVoiceOf(route, dbfs, true)).toBe(0.9)
  })
  it("defaults off, is kept in the store and read back on the next start, and logs each change", () => {
    const logs: unknown[][] = []
    const info = console.info
    console.info = (...args: unknown[]) => void logs.push(args)
    try {
      const store = new Map<string, boolean>()
      const flags = {get: (k: string) => store.get(k), set: (k: string, v: boolean) => void store.set(k, v), remove: (k: string) => void store.delete(k)}
      useFlagStore(flags)
      expect(selfGateBypassed()).toBe(false)
      setSelfGateBypass(true)
      useFlagStore(flags)
      expect(selfGateBypassed()).toBe(true)
      setSelfGateBypass(false)
      expect(store.size).toBe(0)
      expect(logs).toEqual([
        ["AIOS_SELF_GATE_BYPASS", {on: false}],
        ["AIOS_SELF_GATE_BYPASS", {on: true}],
        ["AIOS_SELF_GATE_BYPASS", {on: true}],
        ["AIOS_SELF_GATE_BYPASS", {on: false}],
      ])
    } finally {
      console.info = info
    }
  })
})
