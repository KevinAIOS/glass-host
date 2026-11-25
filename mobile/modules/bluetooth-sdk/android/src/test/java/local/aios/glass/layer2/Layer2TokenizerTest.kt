package local.aios.glass.layer2

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class Layer2TokenizerTest {
    private val byteMap = Layer2Tokenizer.bytesToUnicode()

    /** A toy vocabulary: every byte symbol, its </w> form, and two merges. */
    private fun toy(): Layer2Tokenizer {
        val vocab = JSONObject()
        var id = 0
        for (s in byteMap) vocab.put(s, id++)
        for (s in byteMap) vocab.put("$s</w>", id++)
        vocab.put("ab", id++)
        vocab.put("ab</w>", id++)
        vocab.put("<start_of_text>", id++)
        vocab.put("<end_of_text>", id)
        val doc = JSONObject()
            .put("vocab", vocab)
            .put("merges", org.json.JSONArray().put("a b").put(org.json.JSONArray().put("ab").put("</w>")).put("a b</w>"))
            .put("context_length", 6)
        return Layer2Tokenizer.parse(doc.toString())
    }

    @Test
    fun cleanCollapsesWhitespaceUnescapesAndLowers() {
        assertEquals("a & b c", Layer2Tokenizer.clean("  A &amp;amp; B\n\tC "))
    }

    /** Python's str.isspace() over the BMP, which open_clip's whitespace_clean splits on. */
    private val pythonWhitespace = listOf(0x9, 0xa, 0xb, 0xc, 0xd, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680,
        0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
        0x2028, 0x2029, 0x202f, 0x205f, 0x3000)

    @Test
    fun patternsCarryNoInlineUnicodeFlag() {
        // Android's ICU regex rejects "(?U)" ("Syntax error in regexp pattern near index 3").
        val source = File("src/main/java/local/aios/glass/layer2/Layer2Tokenizer.kt")
        assumeTrue(source.isFile)
        assertFalse(source.readText().contains("(?U)"))
    }

    @Test
    fun whitespaceClassMatchesPythonIsspaceOnTheBmp() {
        val ws = Regex("[${Layer2Tokenizer.WHITESPACE}]")
        val matched = (0 until 0x10000).filter { it !in 0xD800..0xDFFF && ws.matches(String(Character.toChars(it))) }
        assertEquals(pythonWhitespace, matched)
    }

    @Test
    fun cleanCollapsesUnicodeWhitespaceLikePython() {
        val spaced = pythonWhitespace.joinToString("") { "x" + String(Character.toChars(it)) } + "x"
        assertEquals(List(pythonWhitespace.size + 1) { "x" }.joinToString(" "), Layer2Tokenizer.clean(spaced))
        // Zero-width space is not whitespace in Python: it stays inside the word.
        assertEquals("a\u200Bb c", Layer2Tokenizer.clean("a\u200Bb\u3000c"))
    }

    @Test
    fun tokensMatchAcrossUnicodeAndAsciiSpaces() {
        val t = toy()
        assertArrayEquals(t.tokenize("ab c"), t.tokenize("ab\u3000c"))
        assertArrayEquals(t.tokenize("ab c"), t.tokenize("ab\u00A0\u2003 c"))
        // Punctuation runs stop at a Unicode space, as with regex's \s in open_clip.
        assertArrayEquals(t.tokenize("ab !! c"), t.tokenize("ab\u3000!!\u3000c"))
    }

    @Test
    fun bpeMergesByRankAndMarksWordEnd() {
        val t = toy()
        val vocab = { s: String -> t.encode(s) }
        // "ab" → [a, b</w>] has merge "a b</w>" (rank 2) → "ab</w>".
        val ab = vocab("ab")
        assertEquals(1, ab.size)
        // "aab" → a a b</w>: only "a b</w>" applies → [a, ab</w>].
        assertEquals(2, vocab("aab").size)
    }

    @Test
    fun tokenizeTruncatesWithEotAndPadsWithZero() {
        val t = toy()
        val long = t.tokenize("x y z w v u")
        assertEquals(6, long.size)
        assertEquals(t.sot.toLong(), long[0])
        assertEquals(t.eot.toLong(), long[5])
        val short = t.tokenize("x")
        assertArrayEquals(longArrayOf(t.sot.toLong(), t.encode("x")[0].toLong(), t.eot.toLong(), 0, 0, 0), short)
    }

    @Test
    fun halfToFloatHandlesNormalsSubnormalsAndSpecials() {
        assertEquals(1.0f, Layer2Engine.halfToFloat(0x3C00))
        assertEquals(-2.0f, Layer2Engine.halfToFloat(0xC000))
        assertEquals(5.9604645E-8f, Layer2Engine.halfToFloat(0x0001))
        assertEquals(65504f, Layer2Engine.halfToFloat(0x7BFF))
        assertEquals(Float.POSITIVE_INFINITY, Layer2Engine.halfToFloat(0x7C00))
    }

    /**
     * Parity with open_clip: set AIOS_LAYER2_TOKENIZER_CASES to a JSON file
     * {"tokenizer": "<path to tokenizer.json>", "cases": [{"text", "tokens"}]}
     * produced by open_clip's tokenizer. Skipped when unset.
     */
    @Test
    fun matchesOpenClipCases() {
        val path = System.getenv("AIOS_LAYER2_TOKENIZER_CASES")
        assumeTrue(!path.isNullOrEmpty() && File(path).isFile)
        val doc = JSONObject(File(path!!).readText())
        val tokenizerFile = File(doc.getString("tokenizer")).let { if (it.isAbsolute) it else File(File(path).parentFile, it.path) }
        val t = Layer2Tokenizer.parse(tokenizerFile.readText())
        val cases = doc.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val expected = case.getJSONArray("tokens").let { a -> LongArray(a.length()) { a.getLong(it) } }
            assertArrayEquals(case.getString("text"), expected, t.tokenize(case.getString("text")))
        }
    }
}
