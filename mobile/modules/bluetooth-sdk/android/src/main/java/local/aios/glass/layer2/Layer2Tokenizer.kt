package local.aios.glass.layer2

import org.json.JSONArray
import org.json.JSONObject

/**
 * CLIP BPE tokenizer, the same algorithm as open_clip's SimpleTokenizer with
 * clean="lower": html-unescape twice, collapse whitespace, lower-case, split
 * with the CLIP regex, byte-to-unicode map, BPE by merge rank, then
 * [sot] + tokens + [eot], truncated to the context length (last slot = eot)
 * and zero-padded. ftfy is skipped (the contract allows it; phrases are plain
 * English written by the Hub).
 */
class Layer2Tokenizer(
    private val encoder: Map<String, Int>,
    private val ranks: Map<Pair<String, String>, Int>,
    val sot: Int,
    val eot: Int,
    val contextLength: Int,
) {
    private val byteEncoder: Array<String> = bytesToUnicode()
    private val cache = HashMap<String, List<String>>()
    private val pattern = Regex(
        "<start_of_text>|<end_of_text>|'s|'t|'re|'ve|'m|'ll|'d|[\\p{L}]+|[\\p{N}]|[^$WHITESPACE\\p{L}\\p{N}]+",
        RegexOption.IGNORE_CASE,
    )

    fun encode(text: String): IntArray {
        val ids = ArrayList<Int>()
        for (match in pattern.findAll(clean(text))) {
            val token = match.value
            val mapped = if (token == "<start_of_text>" || token == "<end_of_text>") token
            else token.toByteArray(Charsets.UTF_8).joinToString("") { byteEncoder[it.toInt() and 0xFF] }
            val pieces = if (mapped == "<start_of_text>" || mapped == "<end_of_text>") listOf(mapped) else bpe(mapped)
            for (piece in pieces) ids.add(encoder[piece] ?: throw IllegalStateException("LAYER2_TOKEN_UNKNOWN"))
        }
        return ids.toIntArray()
    }

    /** [contextLength] ids for one text, as open_clip's __call__ builds them. */
    fun tokenize(text: String): LongArray {
        val all = ArrayList<Int>()
        all.add(sot)
        for (id in encode(text)) all.add(id)
        all.add(eot)
        val out = LongArray(contextLength)
        val n = minOf(all.size, contextLength)
        for (i in 0 until n) out[i] = all[i].toLong()
        if (all.size > contextLength) out[contextLength - 1] = eot.toLong()
        return out
    }

    @Synchronized
    private fun bpe(token: String): List<String> {
        cache[token]?.let { return it }
        // Code points, so a byte-mapped char above U+00FF stays one symbol.
        val chars = ArrayList<String>()
        var i = 0
        while (i < token.length) {
            val cp = token.codePointAt(i)
            chars.add(String(Character.toChars(cp)))
            i += Character.charCount(cp)
        }
        var word: MutableList<String> = ArrayList(chars)
        word[word.size - 1] = word[word.size - 1] + "</w>"
        if (word.size == 1) {
            val single = listOf(word[0])
            cache[token] = single
            return single
        }
        while (true) {
            var best: Pair<String, String>? = null
            var bestRank = Int.MAX_VALUE
            for (k in 0 until word.size - 1) {
                val pair = Pair(word[k], word[k + 1])
                val rank = ranks[pair] ?: continue
                if (rank < bestRank) { bestRank = rank; best = pair }
            }
            if (best == null) break
            val (first, second) = best
            val merged = ArrayList<String>(word.size)
            var j = 0
            while (j < word.size) {
                if (j < word.size - 1 && word[j] == first && word[j + 1] == second) {
                    merged.add(first + second)
                    j += 2
                } else {
                    merged.add(word[j])
                    j += 1
                }
            }
            word = merged
            if (word.size == 1) break
        }
        cache[token] = word
        return word
    }

    companion object {
        /** tokenizer.json: {"vocab": {...}, "merges": ["a b", ...] or [["a","b"], ...], "sot", "eot", "context_length"}. */
        fun parse(json: String): Layer2Tokenizer {
            val doc = JSONObject(json)
            val vocab = doc.getJSONObject("vocab")
            val encoder = HashMap<String, Int>(vocab.length() * 2)
            val keys = vocab.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                encoder[key] = vocab.getInt(key)
            }
            val merges = doc.getJSONArray("merges")
            val ranks = HashMap<Pair<String, String>, Int>(merges.length() * 2)
            for (r in 0 until merges.length()) {
                val pair = when (val item = merges.get(r)) {
                    is JSONArray -> Pair(item.getString(0), item.getString(1))
                    is String -> {
                        val parts = item.split(' ')
                        require(parts.size == 2) { "LAYER2_TOKENIZER_MERGE_INVALID" }
                        Pair(parts[0], parts[1])
                    }
                    else -> throw IllegalArgumentException("LAYER2_TOKENIZER_MERGE_INVALID")
                }
                if (!ranks.containsKey(pair)) ranks[pair] = r
            }
            val sot = doc.optInt("sot", encoder["<start_of_text>"] ?: -1)
            val eot = doc.optInt("eot", encoder["<end_of_text>"] ?: -1)
            require(sot >= 0 && eot >= 0) { "LAYER2_TOKENIZER_SPECIALS_MISSING" }
            return Layer2Tokenizer(encoder, ranks, sot, eot, doc.optInt("context_length", 77))
        }

        /**
         * Python's str.isspace() set, which open_clip's whitespace_clean splits on.
         * Spelled out instead of `\s` because Android's ICU regex rejects the inline U
         * (UNICODE_CHARACTER_CLASS) flag and desktop Java's `\s` is ASCII-only without it; this way both
         * engines (device and JVM tests) match the same characters.
         */
        internal const val WHITESPACE = "\t\n\u000B\u000C\r\u001C-\u001F \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000"
        private val whitespaceRun = Regex("[$WHITESPACE]+")

        fun clean(text: String): String {
            val unescaped = htmlUnescape(htmlUnescape(text)).trim()
            return unescaped.split(whitespaceRun).filter { it.isNotEmpty() }.joinToString(" ").trim().lowercase()
        }

        private val entity = Regex("&(#[0-9]+|#[xX][0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);")

        /** The entities short English phrases can realistically contain; others are left as-is. */
        fun htmlUnescape(text: String): String = entity.replace(text) { m ->
            val name = m.groupValues[1]
            when {
                name == "amp" -> "&"
                name == "lt" -> "<"
                name == "gt" -> ">"
                name == "quot" -> "\""
                name == "apos" -> "'"
                name == "nbsp" -> " "
                name.startsWith("#x") || name.startsWith("#X") -> name.substring(2).toIntOrNull(16)?.let { String(Character.toChars(it)) } ?: m.value
                else -> name.substring(1).toIntOrNull()?.let { String(Character.toChars(it)) } ?: m.value
            }
        }

        /** GPT-2 / CLIP byte → printable unicode table. */
        fun bytesToUnicode(): Array<String> {
            val bs = ArrayList<Int>()
            for (b in '!'.code..'~'.code) bs.add(b)
            for (b in '¡'.code..'¬'.code) bs.add(b)
            for (b in '®'.code..'ÿ'.code) bs.add(b)
            val cs = ArrayList<Int>(bs)
            var n = 0
            for (b in 0 until 256) {
                if (!bs.contains(b)) {
                    bs.add(b)
                    cs.add(256 + n)
                    n += 1
                }
            }
            val out = Array(256) { "" }
            for (k in bs.indices) out[bs[k]] = String(Character.toChars(cs[k]))
            return out
        }
    }
}
