package local.aios.glass.speech

/**
 * Decides when an utterance that began without a wake word may become a real turn.
 * Ambient noise during a reply must not stop the reply, and noise in the follow-up
 * window must not reach the Hub as an empty turn.
 */
internal object D21BargeInGate {
    const val MIN_BARGE_IN_CHARS = 2
    const val MIN_BARGE_IN_VOICED_MS = 1000
    /** A reply whose speech request started is protected even before its first PCM is played. */
    const val OUTPUT_REQUEST_GUARD_MS = 3000L

    /** Letters/digits/CJK only: punctuation and whitespace never count as speech. */
    fun meaningfulChars(text: String): Int = text.count { it.isLetterOrDigit() }

    /**
     * Returns the acceptance reason, or null to keep listening silently.
     * "wake": a wake word or name; "interrupt": 「停」「别说了」 over a reply; "speech": clear speech
     * over a reply; "text": follow-up with text.
     *
     * [recentSpoken]: what the reply just said. Over a reply, speech that is the reply's own echo
     * (D21EchoFilter) never stops it, and until [D21EchoFilter.DECIDE_CHARS] chars are recognized the
     * text is too short to tell apart; the utterance's [final] text decides whatever its length.
     */
    fun accept(keyword: Boolean, playbackActive: Boolean, text: String, voicedMs: Int,
               recentSpoken: String = "", final: Boolean = false): String? = when {
        keyword -> "wake"
        playbackActive -> when {
            D21EchoFilter.isInterruptPhrase(text) -> "interrupt"
            meaningfulChars(text) < MIN_BARGE_IN_CHARS || voicedMs < MIN_BARGE_IN_VOICED_MS -> null
            recentSpoken.isBlank() -> "speech"
            D21EchoFilter.isEcho(text, recentSpoken) -> null
            !final && D21EchoFilter.normalize(text).size < D21EchoFilter.DECIDE_CHARS -> null
            else -> "speech"
        }
        else -> if (meaningfulChars(text) >= 1) "text" else null
    }

    /** Why a never-accepted utterance was dropped. */
    fun ignoredReason(text: String, recentSpoken: String = ""): String = when {
        meaningfulChars(text) == 0 -> "no_text"
        recentSpoken.isNotBlank() && D21EchoFilter.isEcho(text, recentSpoken) -> "echo"
        else -> "noise_short"
    }

    fun outputGuarded(playback: Boolean, outputRequestedAt: Long, now: Long): Boolean =
        playback || (outputRequestedAt > 0 && now - outputRequestedAt in 0 until OUTPUT_REQUEST_GUARD_MS)
}
