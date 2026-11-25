package local.aios.glass.speech

import android.content.SharedPreferences
import java.util.Locale

/**
 * Runtime boost/threshold for the two built-in wake words (可乐, 你好可乐), tunable
 * without rebuilding the APK. Sherpa's createStream(extra) appends the spotter's
 * keywords file after the extra phrases, and a duplicate phrase keeps the file's
 * threshold, so a stream spec cannot override a built-in word. The spotter is
 * rebuilt instead from a keywords file carrying the tuned values; name keywords
 * stay in the stream spec. Defaults equal the bundled keywords.txt.
 */
object D21KwsTuning {
    data class Tuning(val boost: Double, val threshold: Double) {
        val isDefault: Boolean get() = this == DEFAULT
    }

    val DEFAULT = Tuning(D21WakeNames.SCORE.toDouble(), D21WakeNames.THRESHOLD.toDouble())
    const val PREFS = "aios_d21_kws_tuning"
    private const val KEY = "tuning"
    private val LINE = Regex("^(.*?)\\s+:([0-9.]+)\\s+#([0-9.]+)\\s+@(\\S+)\\s*$")

    /** Sherpa treats 0 as "use the config default"; keep both strictly positive and the threshold a probability. */
    fun validate(boost: Double, threshold: Double): Tuning {
        require(boost.isFinite() && boost > 0.0 && boost <= 10.0) { "KWS_BOOST_OUT_OF_RANGE" }
        require(threshold.isFinite() && threshold > 0.0 && threshold < 1.0) { "KWS_THRESHOLD_OUT_OF_RANGE" }
        return Tuning(boost, threshold)
    }

    fun format(value: Double): String {
        val text = String.format(Locale.ROOT, "%.4f", value).trimEnd('0')
        return if (text.endsWith('.')) "${text}0" else text
    }

    /** Rewrites only the built-in wake lines of the bundled keywords file; any other line is kept verbatim. */
    fun keywordsText(bundled: String, tuning: Tuning): String = bundled.lineSequence()
        .filter { it.isNotBlank() }
        .joinToString("\n", postfix = "\n") { line ->
            val match = LINE.matchEntire(line.trim())
            if (match == null || match.groupValues[4] !in D21WakeWords.keywords) line.trim()
            else "${match.groupValues[1]} :${format(tuning.boost)} #${format(tuning.threshold)} @${match.groupValues[4]}"
        }

    fun encode(tuning: Tuning): String = "${format(tuning.boost)},${format(tuning.threshold)}"

    fun decode(value: String?): Tuning {
        val parts = value?.split(',') ?: return DEFAULT
        if (parts.size != 2) return DEFAULT
        return runCatching { validate(parts[0].trim().toDouble(), parts[1].trim().toDouble()) }.getOrDefault(DEFAULT)
    }

    fun load(prefs: SharedPreferences): Tuning = decode(prefs.getString(KEY, null))

    /** Synchronous so a value set right before an app restart survives it. */
    fun save(prefs: SharedPreferences, tuning: Tuning) {
        if (tuning.isDefault) prefs.edit().remove(KEY).commit() else prefs.edit().putString(KEY, encode(tuning)).commit()
    }
}
