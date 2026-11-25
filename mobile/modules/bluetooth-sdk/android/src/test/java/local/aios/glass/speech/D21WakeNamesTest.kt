package local.aios.glass.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class D21WakeNamesTest {
    private val tokens = D21WakeNames.parseTokens(File("src/main/assets/aios-kws/tokens.txt").readText())

    @Test
    fun splitsInitialsAndFinals() {
        assertEquals(listOf("k", "ě"), D21WakeNames.syllableTokens("kě"))
        assertEquals(listOf("zh", "ù"), D21WakeNames.syllableTokens("zhù"))
        assertEquals(listOf("sh", "ǒu"), D21WakeNames.syllableTokens("shǒu"))
        assertEquals(listOf("ài"), D21WakeNames.syllableTokens("ài"))
        assertEquals(listOf("y", "ī"), D21WakeNames.syllableTokens("yī"))
        assertEquals(listOf("l", "ǜ"), D21WakeNames.syllableTokens("lǜ"))
    }

    /** The platform transliterator reproduces the hand-made bundled keywords exactly. */
    @Test
    fun icuPinyinMatchesBundledKeywordLines() {
        val bundled = File("src/main/assets/aios-kws/keywords.txt").readLines().filter { it.isNotBlank() }
        val pinyin = D21WakeNames.icuPinyin()
        for (line in bundled) {
            val name = line.substringAfter("@").trim()
            val expected = line.substringBefore(":").trim()
            val syllables = pinyin(name)!!.trim().split(Regex("\\s+"))
            assertEquals(name, expected, syllables.flatMap { D21WakeNames.syllableTokens(it) }.joinToString(" "))
        }
    }

    @Test
    fun buildsSpecsAndRejectsWhatTheModelCannotSpell() {
        val result = D21WakeNames.build(listOf("做饭助手", "可乐", "Cooking", "做饭助手", "性格助手"), tokens, D21WakeNames.icuPinyin())
        assertEquals(listOf("做饭助手", "性格助手"), result.phrases.map { it.keyword })
        assertEquals("z uò f àn zh ù sh ǒu :1.5 #0.35 @做饭助手", result.phrases[0].spec)
        assertEquals("not_chinese", result.rejected["Cooking"])
        assertTrue(result.spec.contains("/"))
        val unknown = D21WakeNames.build(listOf("做饭"), setOf("z"), { "zuò fàn" })
        assertEquals("token_unknown", unknown.rejected["做饭"])
    }
}
