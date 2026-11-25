/** Values from the native phone observer; unavailable is never turned into false. */
export type PhoneStateUnavailable = "permission_denied" | "not_supported" | "no_data_yet"
export type PhoneState = {
  screen: "on" | "off" | PhoneStateUnavailable
  unlocked: boolean | PhoneStateUnavailable
  inCall: boolean | PhoneStateUnavailable
  headphones: boolean | PhoneStateUnavailable
}

export interface PhoneStateModule {
  snapshot(): Promise<unknown>
  addListener(name: "change", listener: (value: unknown) => void): {remove(): void}
}

const unavailable = (value: unknown): PhoneStateUnavailable =>
  value === "permission_denied" || value === "not_supported" ? value : "no_data_yet"
const boolean = (value: unknown): boolean | PhoneStateUnavailable => typeof value === "boolean" ? value : unavailable(value)
export const unavailablePhoneState = (reason: PhoneStateUnavailable): PhoneState =>
  ({screen: reason, unlocked: reason, inCall: reason, headphones: reason})

export function parsePhoneState(value: unknown): PhoneState {
  const state = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    screen: state.screen === "on" || state.screen === "off" ? state.screen : unavailable(state.screen),
    unlocked: state.screen === "off" ? false : boolean(state.unlocked),
    inCall: boolean(state.inCall),
    headphones: boolean(state.headphones),
  }
}

/** A delayed initial snapshot must not overwrite a newer event or survive teardown. */
export function observePhoneState(native: PhoneStateModule | null, listener: (state: PhoneState) => void): () => void {
  if (!native) {listener(unavailablePhoneState("not_supported")); return () => {}}
  let active = true
  let revision = 0
  let subscription: {remove(): void}
  try {
    subscription = native.addListener("change", value => {if (active) {revision++; listener(parsePhoneState(value))}})
  } catch {listener(unavailablePhoneState("not_supported")); return () => {}}
  const initialRevision = revision
  void Promise.resolve().then(() => native.snapshot()).then(value => {
    if (active && revision === initialRevision) listener(parsePhoneState(value))
  }, () => {
    if (active && revision === initialRevision) listener(unavailablePhoneState("no_data_yet"))
  })
  return () => {if (active) {active = false; subscription.remove()}}
}
