/** Native frame time relative to the native capture's start, mapped conservatively to this JS clock. */
export function metaFrameLowerBound(requestedAt: number, frameElapsedMs: number | undefined, elapsedMs: number): number | undefined {
  if (!Number.isFinite(requestedAt) || !Number.isFinite(elapsedMs) || elapsedMs < 0 ||
      typeof frameElapsedMs !== "number" || !Number.isFinite(frameElapsedMs) || frameElapsedMs < -1000 || frameElapsedMs > elapsedMs) return undefined
  // Native execution can start after this call; adding its measured relative
  // frame time remains a lower bound and never substitutes the current time.
  return requestedAt + frameElapsedMs
}
