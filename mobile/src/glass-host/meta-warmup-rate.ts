/** Optional adapter capability: old native builds retain their ordinary warmup. */
type RatePort = {
  warmup(owner: string, durationMs: number): Promise<void>
  warmupWithFps?(owner: string, durationMs: number, requestedFps: number): Promise<{requested_fps: number; actual_fps: number; reused: boolean}>
}
export async function warmupMetaWithRate(native: RatePort, owner: string, durationMs: number, requestedFps = 2) {
  const requested = Number.isFinite(requestedFps) ? Math.max(2, Math.min(30, requestedFps)) : 2
  if (native.warmupWithFps) return {...await native.warmupWithFps(owner, durationMs, requested), supported: true}
  await native.warmup(owner, durationMs)
  // An older adapter cannot report the current SDK rate; do not claim the requested upgrade happened.
  return {requested_fps: requested, actual_fps: null, reused: null, supported: false}
}
