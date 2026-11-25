package local.aios.glass.speech

import java.text.Normalizer

/**
 * Experience names as extra KWS keywords (design 对话路由 §7). The bundled
 * zipformer zh-en KWS model uses "ppinyin" tokens: each Chinese syllable is its
 * initial plus its tonal final ("可乐" → "k ě l è"). Names are converted with the
 * platform's ICU Han-Latin transliterator (no extra dependency) and every token
 * is checked against the model's tokens.txt; anything else is rejected, since
 * Sherpa refuses a keyword stream containing an unknown token.
 */
internal object D21WakeNames {
    const val SCORE = "1.5"
    const val THRESHOLD = "0.35"
    private val HAN = Regex("^[\\u4e00-\\u9fff]{2,10}$")
    // Longest first so "zh" wins over "z". y/w are their own tokens in this model.
    private val INITIALS = listOf("zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h",
        "j", "q", "x", "r", "z", "c", "s", "y", "w")

    data class Phrase(val keyword: String, val spec: String)
    data class Result(val phrases: List<Phrase>, val rejected: Map<String, String>) {
        /** Sherpa createStream() separates extra keywords with '/'. */
        val spec: String get() = phrases.joinToString("/") { it.spec }
    }

    /** Splits one tonal pinyin syllable into model tokens: initial + final, or the bare final. */
    fun syllableTokens(syllable: String): List<String> {
        val s = Normalizer.normalize(syllable.trim().lowercase(), Normalizer.Form.NFC)
        val initial = INITIALS.firstOrNull { s.startsWith(it) && s.length > it.length }
        return if (initial == null) listOf(s) else listOf(initial, s.substring(initial.length))
    }

    /**
     * [pinyin] maps a Han string to space-separated tonal syllables, one per
     * character (ICU "Han-Latin" output); null when unavailable.
     */
    fun build(names: List<String>, validTokens: Set<String>, pinyin: (String) -> String?): Result {
        val phrases = ArrayList<Phrase>()
        val rejected = LinkedHashMap<String, String>()
        val seen = HashSet<String>(D21WakeWords.keywords)
        for (raw in names) {
            val name = raw.trim()
            if (name.isEmpty() || name in seen) continue
            if (!HAN.matches(name)) { rejected[name] = "not_chinese"; continue }
            val syllables = pinyin(name)?.trim()?.split(Regex("\\s+"))?.filter { it.isNotEmpty() }
            if (syllables == null) { rejected[name] = "pinyin_unavailable"; continue }
            if (syllables.size != name.length) { rejected[name] = "pinyin_mismatch"; continue }
            val tokens = syllables.flatMap { syllableTokens(it) }
            val unknown = tokens.firstOrNull { it !in validTokens }
            if (unknown != null) { rejected[name] = "token_unknown"; continue }
            seen.add(name)
            phrases.add(Phrase(name, "${tokens.joinToString(" ")} :$SCORE #$THRESHOLD @$name"))
        }
        return Result(phrases, rejected)
    }

    fun parseTokens(text: String): Set<String> =
        text.lineSequence().mapNotNull { line -> line.trim().split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotEmpty() } }.toSet()

    /** Platform ICU (API 29+). Returns null on older devices or when the rule set is missing. */
    fun icuPinyin(): (String) -> String? {
        if (android.os.Build.VERSION.SDK_INT < 29) return { null }
        val transliterator = try { android.icu.text.Transliterator.getInstance("Han-Latin") } catch (_: Throwable) { null }
            ?: return { null }
        return { text -> try { synchronized(transliterator) { transliterator.transliterate(text) } } catch (_: Throwable) { null } }
    }
}
