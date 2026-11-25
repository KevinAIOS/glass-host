package local.aios.glass.audio

/** Diagnostic-only MediaPlayer position observation after the existing unmute boundary. */
internal class SelectedPlaybackProgress {
    private var baseline: Int? = null
    private var recorded = false
    fun unmuted(positionMs: Int) { baseline = positionMs.takeIf { it >= 0 } }
    fun observe(positionMs: Int, at: Long): Map<String, Any>? {
        val start = baseline ?: return null
        if (recorded || positionMs <= start || at < 0) return null
        recorded = true
        return mapOf("selectedAudioProgressMonotonicMs" to at, "playerPositionMs" to positionMs,
            "positionAtUnmuteMs" to start, "headObservationBasis" to "existing_player_progress_loop",
            "latencyScope" to "media_player_position_not_acoustic")
    }
}
