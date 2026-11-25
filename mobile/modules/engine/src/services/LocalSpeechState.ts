type Listener = (state: Record<string, unknown>) => void
const listeners = new Set<Listener>()
let state: Record<string, unknown> = {service: "transcription", status: "stopped"}
export function publishSpeechState(next: Record<string, unknown>) {
  state = {service: "transcription", timestamp: Date.now(), ...next}
  for (const fn of listeners) fn(state)
}
export function onSpeechState(fn: Listener) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function speechState() {
  return {...state}
}
