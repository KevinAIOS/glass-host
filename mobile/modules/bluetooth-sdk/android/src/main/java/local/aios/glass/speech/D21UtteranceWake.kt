package local.aios.glass.speech

/**
 * Wake state of the utterance in progress (worker thread only).
 *
 * VAD can open an utterance (follow-up window, barge-in candidate) before KWS hears the
 * wake word, so KWS keeps listening until one is known for the utterance. A later hit
 * upgrades the same utterance instead of starting a new one: while still tentative it is
 * carried by utterance_start once the turn is accepted; after utterance_start was sent it
 * is announced separately (utterance_wake) so the Hub submission still carries the wake.
 */
internal class D21UtteranceWake {
    enum class Hit { NONE, PENDING, UPGRADED }

    /** Wake keyword already announced to JS for this utterance. */
    var keyword = ""; private set
    /** Wake keyword heard while the utterance is still tentative (not yet announced). */
    var pending = ""; private set
    /** utterance_start was sent for this utterance. */
    var announced = false; private set

    fun reset() { keyword = ""; pending = ""; announced = false }

    /** A new utterance opens; [tentative] ones are announced later by [accept]. */
    fun begin(keyword: String, tentative: Boolean) {
        reset()
        if (tentative) pending = keyword else { this.keyword = keyword; announced = true }
    }

    /** KWS is fed while no wake word is known for the current utterance (or none is open). */
    fun listening(): Boolean = keyword.isEmpty() && pending.isEmpty()

    /** A KWS hit inside the utterance; hits after a wake word is known are ignored. */
    fun onKeyword(hit: String): Hit = when {
        hit.isEmpty() || !listening() -> Hit.NONE
        !announced -> { pending = hit; Hit.PENDING }
        else -> { keyword = hit; Hit.UPGRADED }
    }

    /** The tentative utterance becomes a turn: returns the keyword its utterance_start carries. */
    fun accept(): String {
        announced = true; keyword = pending; pending = ""
        return keyword
    }

    companion object {
        fun wakeKind(keyword: String): String = when {
            keyword.isEmpty() -> ""
            keyword in D21WakeWords.keywords -> "kola"
            else -> "name"
        }

        /** The wake fields shared by utterance_start and utterance_wake. */
        fun fields(keyword: String): Map<String, Any> {
            val kind = wakeKind(keyword)
            return mapOf("wake" to keyword.isNotEmpty(), "keyword" to keyword, "wakeKind" to kind,
                "wakeName" to if (kind == "name") keyword else "")
        }
    }
}
