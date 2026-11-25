package local.aios.glass.speech

/** The two explicit wake forms shared by asset validation, events and ASR cleanup. */
internal object D21WakeWords {
    val keywords = listOf("可乐", "你好可乐")
    private val prefix = Regex("^(你好[，,、\\s]*)?可乐[，,。.!！?？\\s]*")

    fun stripPrefix(text: String): String = text.trim().replace(prefix, "").trim()

    /** How much other sound (in recognized characters) the wake pre-roll may hold before the wake phrase. */
    const val MAX_ONSET_LEAD_CHARS = 4
    private val leadingPunctuation = Regex("^[，,。.!！?？、\\s]+")

    /**
     * For an utterance KWS opened with [keyword]: the recognizer was fed the long wake pre-roll,
     * so its text holds the whole wake phrase, possibly after a little earlier sound. Remove
     * everything through the wake phrase when it starts within [MAX_ONSET_LEAD_CHARS]; otherwise
     * fall back to [stripPrefix]. Only for KWS-opened utterances: in a VAD-opened one,
     * 「我想喝可乐」 is a request, not a wake.
     */
    fun stripOnsetWake(text: String, keyword: String): String {
        val trimmed = text.trim()
        val forms = buildList {
            if (keyword.isNotEmpty() && keyword !in keywords) add(keyword)
            add("你好可乐"); add("可乐")
        }
        for (form in forms) {
            val at = trimmed.indexOf(form)
            if (at in 0..MAX_ONSET_LEAD_CHARS) return trimmed.substring(at + form.length).replace(leadingPunctuation, "").trim()
        }
        return stripPrefix(trimmed)
    }
}
