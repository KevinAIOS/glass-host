const suppressionSources = new Set<string>()

/**
 * Keep the glasses LC3 transport alive while dropping mic audio before cloud
 * STT. Sources are reference-counted by id so overlapping playback cannot
 * reopen the uplink until every active source has released.
 *
 * Suppression is global to the uplink: one source silences STT for every app.
 * That is why no platform path arms it any more (spoken TTS used to, which made
 * every assistant reply punch a hole in Live Translation and Captions). The
 * mechanism stays because it is the right primitive for an explicit,
 * caller-scoped mute; see OS-1741 for the per-app opt-in that will use it.
 */
export function setAudioCloudUplinkSuppressed(sourceId: string, suppressed: boolean): void {
  if (suppressed) suppressionSources.add(sourceId)
  else suppressionSources.delete(sourceId)
}

export function isAudioUplinkSuppressed(): boolean {
  return suppressionSources.size > 0
}
export function clearAudioUplinkSuppression(): void {
  suppressionSources.clear()
}
