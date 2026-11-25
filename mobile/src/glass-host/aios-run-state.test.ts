import {describe, expect, test} from "bun:test"
import {acceptAiosRunState, getAiosRunState, withAiosAdmission} from "./aios-run-state"

const state = (paused: boolean) => acceptAiosRunState({paused, generation: getAiosRunState().generation + 1, phase: paused ? "pausing" : "running"})
describe("AIOS runtime admission", () => {
  test("pause aborts live work, and resume cannot admit its late response", async () => {
    state(false)
    let signal: AbortSignal | undefined
    let finish!: (value: string) => void
    const result = withAiosAdmission(s => {signal = s; return new Promise<string>(resolve => {finish = resolve})})
    state(true)
    expect(signal?.aborted).toBe(true)
    state(false)
    finish("old output")
    await expect(result).rejects.toThrow("已取消")
  })
  test("paused state prevents work from starting", async () => {
    state(true)
    let calls = 0
    await expect(withAiosAdmission(async () => {calls++; return "unexpected"})).rejects.toThrow("已暂停")
    expect(calls).toBe(0)
  })
  test("stale native generations cannot undo pause", () => {
    state(true)
    acceptAiosRunState({paused: false, generation: getAiosRunState().generation - 1, phase: "running"})
    expect(getAiosRunState().paused).toBe(true)
  })
  test("caller cancellation survives native completion", async () => {
    state(false)
    const abort = new AbortController()
    const result = withAiosAdmission(async () => {abort.abort(); return "late"}, abort.signal)
    await expect(result).rejects.toThrow("已取消")
  })
})
