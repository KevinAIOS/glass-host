/**
 * 打包不带假数据. In a release build the 开发者 page and the fake data source
 * are off until the user unlocks them (7 taps on the version in 关于). A debug
 * build (__DEV__) has them from the start. The flag lives on the phone.
 */
export type FlagStore = {get(key: string): boolean | undefined; set(key: string, value: boolean): void; remove(key: string): void}

const KEY = "developer.unlocked.v1"
export const UNLOCK_TAPS = 7
const isDebugBuild = () => typeof __DEV__ !== "undefined" && __DEV__

let store: FlagStore | undefined
let unlocked = false
const SELF_GATE_BYPASS_KEY = "voice.self-gate-bypass.v1"
let selfGateBypass = false
const logSelfGateBypass = () => console.info("AIOS_SELF_GATE_BYPASS", {on: selfGateBypass})
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((fn) => fn())

/** Where the flag is kept (react-native-mmkv on the phone; a Map in tests). */
export function useFlagStore(next: FlagStore | undefined) {
  store = next
  try {
    unlocked = !!next?.get(KEY)
  } catch {
    unlocked = false
  }
  try {
    selfGateBypass = !!next?.get(SELF_GATE_BYPASS_KEY)
  } catch {
    selfGateBypass = false
  }
  if (next) logSelfGateBypass()
  notify()
}
export const subscribeDevFlags = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
/** Developer features (开发者 page, 假数据, legacy screens) are reachable. */
export const developerEnabled = () => isDebugBuild() || unlocked
/** Fake data can only be selected where developer features are on. A release build never sees it. */
export const fakeDataAllowed = () => developerEnabled()
export const developerUnlocked = () => unlocked

export function setDeveloperUnlocked(value: boolean) {
  unlocked = value
  try {
    if (value) store?.set(KEY, true)
    else store?.remove(KEY)
  } catch {
    // Kept for this run only.
  }
  notify()
}

/**
 * 测试模式：不按音量判断是不是本人. Smoke tests play speech from a speaker near the glasses, which the
 * loudness check (runtime-voice-native OWN_VOICE_DBFS) would call someone else (Hub drops it as not_self).
 * On: every utterance counts as the wearer's own. Off (default): unchanged. Kept on the phone.
 */
export const selfGateBypassed = () => selfGateBypass
export function setSelfGateBypass(value: boolean) {
  selfGateBypass = value
  try {
    if (value) store?.set(SELF_GATE_BYPASS_KEY, true)
    else store?.remove(SELF_GATE_BYPASS_KEY)
  } catch {
    // Kept for this run only.
  }
  logSelfGateBypass()
  notify()
}

/** Counts taps on the version line; the 7th unlocks. Returns how many are left, 0 when unlocked now. */
export class UnlockTaps {
  private count = 0
  private last = 0
  constructor(private readonly windowMs = 2500, private readonly now: () => number = Date.now) {}
  tap(): number {
    const at = this.now()
    if (at - this.last > this.windowMs) this.count = 0
    this.last = at
    this.count += 1
    if (this.count >= UNLOCK_TAPS) {
      this.count = 0
      setDeveloperUnlocked(true)
      return 0
    }
    return UNLOCK_TAPS - this.count
  }
}
