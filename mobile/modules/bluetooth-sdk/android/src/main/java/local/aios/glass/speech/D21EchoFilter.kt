package local.aios.glass.speech

/**
 * The glasses microphone hears the glasses speaker: while a reply plays, ASR can turn the reply's
 * own words into "user speech" that would stop the reply (10-07 kola loop: 「我先继续盯着…」 heard
 * back as 「救主我先继续盯着」). Same rule as mobile/src/glass-host/echo-filter.ts, so the phone and
 * the barge-in gate agree on what is echo. Pure text comparison, no model.
 */
internal object D21EchoFilter {
    /** Spoken sentences older than this (after playback ended) are no longer compared. */
    const val RECENT_MS = 10_000L
    /** At or above this similarity the text is the reply's echo. */
    const val SIMILARITY = 0.6
    /** This short (normalized chars) and found verbatim in recent speech: echo. */
    const val SHORT_MAX_CHARS = 4
    /** During playback a non-wake utterance needs this many chars before it can be told from echo. */
    const val DECIDE_CHARS = 6

    private val INTERRUPT = Regex("^(?:好了|行了|可以了)?(?:停|停下|停止|停一下|停停|别说了|不要说了|别讲了|闭嘴|安静)(?:吧|啊|呀|了)?$")

    /** Letters and digits only, lower-cased, as code points. */
    fun normalize(text: String): List<String> {
        val out = ArrayList<String>()
        var index = 0
        val lower = text.lowercase()
        while (index < lower.length) {
            val cp = lower.codePointAt(index)
            if (Character.isLetterOrDigit(cp)) out.add(String(Character.toChars(cp)))
            index += Character.charCount(cp)
        }
        return out
    }

    /** 「停」「别说了」…: an explicit request to stop, never treated as echo and never delayed. */
    fun isInterruptPhrase(text: String): Boolean {
        val compact = normalize(text).joinToString("")
        return compact.isNotEmpty() && compact.length <= 8 && INTERRUPT.matches(compact)
    }

    /** Mean of bigram and character containment, as a share of the utterance (0..1). */
    fun similarity(utterance: String, recent: String): Double {
        val said = normalize(utterance)
        val heard = normalize(recent)
        if (said.isEmpty() || heard.isEmpty()) return 0.0
        if (said.size <= SHORT_MAX_CHARS && heard.joinToString("").contains(said.joinToString(""))) return 1.0
        if (said.size < 2) return 0.0
        val heardBigrams = (0 until heard.size - 1).map { heard[it] + heard[it + 1] }.toHashSet()
        val saidBigrams = (0 until said.size - 1).map { said[it] + said[it + 1] }
        val bigramShare = saidBigrams.count { it in heardBigrams }.toDouble() / saidBigrams.size
        val heardChars = heard.toHashSet()
        val charShare = said.count { it in heardChars }.toDouble() / said.size
        return (bigramShare + charShare) / 2
    }

    fun isEcho(utterance: String, recent: String): Boolean = similarity(utterance, recent) >= SIMILARITY
}

/** Sentences the reply has spoken (or is speaking), kept until RECENT_MS after playback ended. */
internal class D21EchoMemory(private val now: () -> Long) {
    private class Entry(val text: String, var endedAt: Long?)
    private val entries = ArrayList<Entry>()

    @Synchronized fun spoke(text: String) {
        prune()
        if (text.isNotBlank()) entries.add(Entry(text, null))
    }

    @Synchronized fun ended() {
        val at = now()
        for (entry in entries) if (entry.endedAt == null) entry.endedAt = at
    }

    @Synchronized fun reset() { entries.clear() }

    @Synchronized fun recentText(): String {
        prune()
        return entries.joinToString("\n") { it.text }
    }

    private fun prune() {
        val at = now()
        entries.removeAll { entry -> entry.endedAt?.let { at - it > D21EchoFilter.RECENT_MS } == true }
    }
}
