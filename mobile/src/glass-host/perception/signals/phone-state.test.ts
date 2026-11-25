import {expect, test} from "bun:test"
import {observePhoneState, parsePhoneState, type PhoneState, type PhoneStateModule} from "./phone-state"

const reading = {screen: "on", unlocked: true, inCall: false, headphones: true} as const
const flush = async () => {for (let i = 0; i < 5; i++) await Promise.resolve()}

test("native phone readings retain unavailable states and do not expose extra device data", () => {
  expect(parsePhoneState({...reading, inCall: "permission_denied", number: "private"})).toEqual({
    screen: "on", unlocked: true, inCall: "permission_denied", headphones: true,
  })
  expect(parsePhoneState({...reading, screen: "off"}).unlocked).toBe(false)
  expect(parsePhoneState({screen: "unknown", unlocked: null, inCall: "false", headphones: 1})).toEqual({
    screen: "no_data_yet", unlocked: "no_data_yet", inCall: "no_data_yet", headphones: "no_data_yet",
  })
})

test("new native phone events win over an older in-flight initial snapshot", async () => {
  const states: PhoneState[] = []
  let resolve!: (value: unknown) => void
  let changed!: (value: unknown) => void
  let removed = 0
  const native: PhoneStateModule = {
    snapshot: () => new Promise(done => {resolve = done}),
    addListener: (_name, listener) => {changed = listener; return {remove() {removed++}}},
  }
  const stop = observePhoneState(native, state => states.push(state))
  await flush()
  changed({...reading, inCall: true})
  resolve(reading)
  await flush()
  expect(states).toEqual([{...reading, inCall: true}])
  stop(); stop()
  changed({...reading, inCall: false})
  expect(states).toHaveLength(1)
  expect(removed).toBe(1)
})

test("phone observation teardown discards late initial results; missing bridge stays unavailable", async () => {
  const states: PhoneState[] = []
  let resolve!: (value: unknown) => void
  const stop = observePhoneState({
    snapshot: () => new Promise(done => {resolve = done}),
    addListener: () => ({remove() {}}),
  }, state => states.push(state))
  await flush()
  stop(); resolve(reading); await flush()
  expect(states).toHaveLength(0)
  observePhoneState(null, state => states.push(state))()
  expect(states[0]).toEqual({screen: "not_supported", unlocked: "not_supported", inCall: "not_supported", headphones: "not_supported"})
})

test("a failed initial snapshot cannot erase a newer phone state event", async () => {
  const states: PhoneState[] = []
  let reject!: (error: Error) => void
  let changed!: (value: unknown) => void
  const stop = observePhoneState({
    snapshot: () => new Promise((_done, fail) => {reject = fail}),
    addListener: (_name, listener) => {changed = listener; return {remove() {}}},
  }, state => states.push(state))
  await flush()
  changed({...reading, inCall: "permission_denied"})
  reject(new Error("native stopped")); await flush()
  expect(states).toHaveLength(1)
  expect(states[0].inCall).toBe("permission_denied")
  stop()
})
