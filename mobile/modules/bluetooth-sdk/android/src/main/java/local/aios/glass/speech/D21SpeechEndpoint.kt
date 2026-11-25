package local.aios.glass.speech

/**
 * End-of-turn policy driven by the received 16 kHz PCM sample count.
 * Keep the capture path's existing held VAD Boolean for each complete input
 * chunk; only replace worker wall time with an audio clock. The caller retains
 * the separate no-PCM timeout and resets this policy after a capture gap.
 */
internal class D21SpeechEndpoint {
    enum class Reason(val wireValue: String) {
        SILENCE("silence"),
        RECOGNIZER_ENDPOINT("recognizer_endpoint"),
        MAX_DURATION("max_duration"),
        SEMANTIC_COMPLETE("semantic_complete"),
    }

    data class Snapshot(val active: Boolean, val durationSamples: Long, val silenceSamples: Long) {
        val durationMs: Long get() = durationSamples / 16
        val silenceMs: Long get() = silenceSamples / 16
    }

    private var active = false
    private var anchored = false
    private var totalSamples = 0L
    private var silenceSamples = 0L
    private var revision = 0L
    private var candidateId: Long? = null
    private var candidateTested = false
    private var semanticComplete = false

    @Synchronized fun begin() {
        reset()
        active = true
    }

    @Synchronized fun reset() {
        active = false
        anchored = false
        totalSamples = 0
        silenceSamples = 0
        revision++
        candidateId = null
        candidateTested = false
        semanticComplete = false
    }

    @Synchronized fun snapshot() = Snapshot(active, totalSamples, silenceSamples)

    /**
     * Call once per received PCM chunk with its last/held VAD result. The wake
     * chunk establishes time zero, matching startedAt/lastSpeechAt at its read
     * completion; its samples are not elapsed time in this utterance.
     */
    @Synchronized fun onChunk(speech: Boolean, samples: Int) {
        require(samples in 1..16000) { "Endpoint requires a nonempty bounded PCM chunk" }
        if (!active) return
        if (!anchored) {
            anchored = true
            return
        }
        totalSamples += samples
        if (speech) {
            silenceSamples = 0
            revision++
            candidateId = null
            candidateTested = false
            semanticComplete = false
        } else {
            silenceSamples += samples
        }
    }

    /** One asynchronous probe per silence stretch, using only already-received PCM. */
    @Synchronized fun candidate(caughtUp: Boolean = true): Long? {
        if (!active || !caughtUp || candidateTested || totalSamples < MIN_UTTERANCE_SAMPLES ||
            silenceSamples < EARLY_SILENCE_SAMPLES || silenceSamples >= FALLBACK_SILENCE_SAMPLES) return null
        candidateTested = true
        return (++revision).also { candidateId = it }
    }

    @Synchronized fun acceptCandidate(id: Long, complete: Boolean): Boolean {
        if (!active || candidateId != id || silenceSamples < EARLY_SILENCE_SAMPLES) return false
        candidateId = null
        semanticComplete = complete
        return true
    }

    @Synchronized fun invalidateCandidate() {
        revision++
        candidateId = null
        semanticComplete = false
    }

    /**
     * Returns a reason once, then waits for begin(). Do not finish while queued PCM
     * is still being examined: it may contain resumed speech. The 20-second safety
     * cap remains unconditional. Recognizer endpoints retain their existing role.
     */
    @Synchronized fun decision(
        recognizerEndpoint: Boolean,
        caughtUp: Boolean = true,
        holdForWakeOnly: Boolean = false,
    ): Reason? {
        if (!active) return null
        val reason = when {
            totalSamples >= MAX_UTTERANCE_SAMPLES -> Reason.MAX_DURATION
            !caughtUp -> null
            // Only a wake phrase so far: the request usually follows after a breath. Neither the
            // recognizer's endpoint nor a semantic verdict may close the turn before this longer pause.
            holdForWakeOnly -> if (silenceSamples >= WAKE_ONLY_SILENCE_SAMPLES) Reason.SILENCE else null
            silenceSamples >= FALLBACK_SILENCE_SAMPLES && totalSamples >= MIN_UTTERANCE_SAMPLES -> Reason.SILENCE
            recognizerEndpoint -> Reason.RECOGNIZER_ENDPOINT
            semanticComplete -> Reason.SEMANTIC_COMPLETE
            else -> null
        }
        if (reason != null) active = false
        return reason
    }

    private companion object {
        // Do not round each chunk to milliseconds. On the normal 320-sample /
        // 20ms capture cadence, the 850ms threshold is reached at 860ms.
        const val FALLBACK_SILENCE_SAMPLES = 850L * 16
        const val EARLY_SILENCE_SAMPLES = 200L * 16
        const val MIN_UTTERANCE_SAMPLES = 700L * 16
        const val MAX_UTTERANCE_SAMPLES = 20_000L * 16
        /** Pause allowed after a lone wake phrase (「你好可乐，」) before the turn ends without a request. */
        const val WAKE_ONLY_SILENCE_SAMPLES = 1_500L * 16
    }
}
