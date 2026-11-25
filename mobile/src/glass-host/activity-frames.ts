/**
 * The newest camera frame each Runtime Activity was handed (a data URL), so a page can show a
 * small thumbnail of what it is looking at. One frame per Activity; forgotten when it is dropped.
 */
const frames = new Map<string, string>()
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((listener) => listener())

export function setLatestFrame(activityId: string, dataUrl: string) {
  frames.set(activityId, dataUrl)
  changed()
}
export function forgetLatestFrame(activityId: string) {
  if (frames.delete(activityId)) changed()
}
export function latestFrame(activityId: string | null | undefined): string | undefined {
  return activityId ? frames.get(activityId) : undefined
}
export function subscribeLatestFrames(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
