import {afterEach, describe, expect, it} from "bun:test"
import {UnlockTaps, developerEnabled, developerUnlocked, fakeDataAllowed, setDeveloperUnlocked, useFlagStore} from "./dev-flags"

describe("打包不带假数据", () => {
  afterEach(() => {
    setDeveloperUnlocked(false)
    useFlagStore(undefined)
  })
  it("a release build hides developer features and fake data until unlocked", () => {
    expect(developerEnabled()).toBe(false)
    expect(fakeDataAllowed()).toBe(false)
    setDeveloperUnlocked(true)
    expect(developerEnabled()).toBe(true)
    expect(fakeDataAllowed()).toBe(true)
  })
  it("seven quick taps on the version unlock; slow taps start over; the flag is kept in the store", () => {
    const store = new Map<string, boolean>()
    useFlagStore({get: (k) => store.get(k), set: (k, v) => void store.set(k, v), remove: (k) => void store.delete(k)})
    let now = 0
    const taps = new UnlockTaps(2500, () => now)
    expect([1, 2, 3, 4, 5, 6].map(() => taps.tap())).toEqual([6, 5, 4, 3, 2, 1])
    now = 10_000 // too slow: the count starts over
    expect(taps.tap()).toBe(6)
    for (let i = 0; i < 5; i++) expect(taps.tap()).toBe(5 - i)
    expect(developerUnlocked()).toBe(false)
    expect(taps.tap()).toBe(0)
    expect(developerUnlocked()).toBe(true)
    expect(store.get("developer.unlocked.v1")).toBe(true)
    useFlagStore({get: (k) => store.get(k), set: () => {}, remove: () => {}})
    expect(developerUnlocked()).toBe(true) // read back on the next start
  })
})
