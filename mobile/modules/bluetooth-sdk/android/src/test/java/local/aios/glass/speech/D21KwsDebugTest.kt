package local.aios.glass.speech

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class D21KwsDebugTest {
    private val bundled = File("src/main/assets/aios-kws/keywords.txt").readText()

    @Test
    fun wavHeaderIsCanonicalPcm16kMono() {
        val header = D21KwsDebugCapture.wavHeader(32000)
        val b = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(44, header.size)
        assertEquals("RIFF", String(header, 0, 4, Charsets.US_ASCII))
        assertEquals(36 + 32000, b.getInt(4))
        assertEquals("WAVE", String(header, 8, 4, Charsets.US_ASCII))
        assertEquals("fmt ", String(header, 12, 4, Charsets.US_ASCII))
        assertEquals(16, b.getInt(16))
        assertEquals(1, b.getShort(20).toInt())      // PCM
        assertEquals(1, b.getShort(22).toInt())      // mono
        assertEquals(16000, b.getInt(24))
        assertEquals(32000, b.getInt(28))            // byte rate
        assertEquals(2, b.getShort(32).toInt())      // block align
        assertEquals(16, b.getShort(34).toInt())
        assertEquals("data", String(header, 36, 4, Charsets.US_ASCII))
        assertEquals(32000, b.getInt(40))
    }

    private fun pcm(vararg samples: Int): ByteArray {
        val b = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        samples.forEach { b.putShort(it.toShort()) }
        return b.array()
    }

    @Test
    fun accumulatorSplitsWholeSecondsAndMeasuresLevel() {
        val acc = D21KwsDebugCapture.Accumulator(sampleRate = 4)
        val src = D21KwsDebugCapture.Source("glasses_sco", 16000, 7, "VOICE_COMMUNICATION")
        val first = pcm(16384, -16384, 16384, -32768, 100, 100)
        acc.feed(first, first.size, kwsFed = true, source = src)
        acc.feed(pcm(0, 0), 4, kwsFed = false, source = null)
        val seconds = acc.all()
        assertEquals(2, seconds.size)
        assertEquals(4, seconds[0].samples)
        assertEquals(32768, seconds[0].peak)
        assertEquals(4, seconds[0].kwsFedSamples)
        assertEquals("glasses_sco", seconds[0].source!!.route)
        assertEquals(4, seconds[1].samples)
        assertEquals(2, seconds[1].kwsFedSamples)
        val json = D21KwsDebugCapture.secondJson(seconds[0], sampleRate = 4)
        assertEquals(1000L, json.getLong("kwsFedMs"))
        assertEquals(16000, json.getInt("audioRecordSampleRate"))
        assertEquals(7, json.getInt("routedDeviceType"))
        assertEquals(0.0, json.getDouble("peakDbfs"), 0.01)
        assertFalse(json.getBoolean("kwsScoreAvailable"))
    }

    @Test
    fun accumulatorHonoursPartialLength() {
        val acc = D21KwsDebugCapture.Accumulator()
        val bytes = pcm(1000, 2000, 3000)
        acc.feed(bytes, 4, kwsFed = true, source = null)
        assertEquals(2L, acc.totalSamples)
        assertEquals(2000, acc.current.peak)
    }

    @Test
    fun accumulatorCountsAllZeroChunksPerSecond() {
        val acc = D21KwsDebugCapture.Accumulator(sampleRate = 4)
        acc.feed(pcm(0, 0), 4, kwsFed = true, source = null)
        acc.feed(pcm(5, 0), 4, kwsFed = true, source = null)
        acc.feed(pcm(0, 0), 4, kwsFed = true, source = null) // starts the next second
        val seconds = acc.all()
        assertEquals(listOf(2, 1), seconds.map { it.chunks })
        assertEquals(listOf(1, 1), seconds.map { it.zeroChunks })
        assertEquals(0.5, D21KwsDebugCapture.secondJson(seconds[0], sampleRate = 4).getDouble("zeroChunkRatio"), 0.0001)
        assertEquals(1.0, D21KwsDebugCapture.secondJson(seconds[1], sampleRate = 4).getDouble("zeroChunkRatio"), 0.0001)
    }

    @Test
    fun readStatsSeparateEmptyReadsFromZeroData() {
        val stats = D21KwsDebugCapture.ReadStats()
        val buffer = ByteArray(640)
        stats.feed(buffer, 0, android.media.AudioRecord.RECORDSTATE_RECORDING, 7)
        stats.feed(buffer, 640, android.media.AudioRecord.RECORDSTATE_RECORDING, 7)
        buffer[10] = 3
        stats.feed(buffer, 320, android.media.AudioRecord.RECORDSTATE_RECORDING, 7)
        val second = stats.roll()
        assertEquals(3, second["readCalls"]); assertEquals(1, second["emptyReads"])
        assertEquals(2, second["dataReads"]); assertEquals(1, second["zeroDataReads"])
        assertEquals(960L, second["readBytes"]); assertEquals(0.5, second["zeroChunkRatio"])
        assertEquals("true", second["audioRecordRecording"])
        val idle = stats.roll()
        assertEquals(0, idle["readCalls"]); assertEquals(0L, idle["readBytes"]); assertEquals(-1.0, idle["zeroChunkRatio"])
        assertEquals(7, stats.sessionId)
        assertEquals("connected", D21KwsDebugCapture.scoStateName(android.media.AudioManager.SCO_AUDIO_STATE_CONNECTED))
        assertEquals("unknown", D21KwsDebugCapture.scoStateName(-2))
    }

    @Test
    fun scoParametersStayUnknownUnlessReported() {
        assertEquals("on", D21KwsDebugCapture.parameterValue("bt_wbs=on", "bt_wbs"))
        assertEquals("unknown", D21KwsDebugCapture.parameterValue("", "bt_wbs"))
        assertEquals("unknown", D21KwsDebugCapture.parameterValue("bt_wbs=", "bt_wbs"))
        assertEquals("16000", D21KwsDebugCapture.parameterValue("a=1;bt_samplerate=16000", "bt_samplerate"))
        assertEquals("true", D21KwsDebugCapture.scoWideband("on", "unknown", emptyList()))
        assertEquals("false", D21KwsDebugCapture.scoWideband("unknown", "8000", emptyList()))
        assertEquals("false", D21KwsDebugCapture.scoWideband("unknown", "unknown", listOf(8000)))
        assertEquals("unknown", D21KwsDebugCapture.scoWideband("unknown", "unknown", listOf(8000, 16000)))
    }

    @Test
    fun defaultTuningReproducesBundledKeywordsFile() {
        assertEquals(D21KwsTuning.Tuning(1.5, 0.35), D21KwsTuning.DEFAULT)
        val expected = bundled.lineSequence().filter { it.isNotBlank() }.joinToString("\n", postfix = "\n") { it.trim() }
        assertEquals(expected, D21KwsTuning.keywordsText(bundled, D21KwsTuning.DEFAULT))
    }

    @Test
    fun tunedKeywordsRewriteOnlyBuiltInWakeLines() {
        val text = D21KwsTuning.keywordsText(bundled + "x ī :2.0 #0.5 @其他\n", D21KwsTuning.Tuning(2.25, 0.2))
        assertEquals(listOf(
            "k ě l è :2.25 #0.2 @可乐",
            "n ǐ h ǎo k ě l è :2.25 #0.2 @你好可乐",
            "x ī :2.0 #0.5 @其他",
        ), text.lines().filter { it.isNotBlank() })
    }

    @Test
    fun validationRejectsOutOfRangeValues() {
        for ((boost, threshold) in listOf(0.0 to 0.3, 11.0 to 0.3, 1.5 to 0.0, 1.5 to 1.0, Double.NaN to 0.3)) {
            assertTrue(runCatching { D21KwsTuning.validate(boost, threshold) }.isFailure)
        }
        assertEquals(D21KwsTuning.Tuning(3.0, 0.1), D21KwsTuning.validate(3.0, 0.1))
    }

    @Test
    fun tuningPersistsAndFallsBackToDefault() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val prefs = context.getSharedPreferences(D21KwsTuning.PREFS, Context.MODE_PRIVATE)
        assertEquals(D21KwsTuning.DEFAULT, D21KwsTuning.load(prefs))
        D21KwsTuning.save(prefs, D21KwsTuning.Tuning(2.0, 0.25))
        val reopened = context.getSharedPreferences(D21KwsTuning.PREFS, Context.MODE_PRIVATE)
        assertEquals(D21KwsTuning.Tuning(2.0, 0.25), D21KwsTuning.load(reopened))
        D21KwsTuning.save(prefs, D21KwsTuning.DEFAULT)
        assertFalse(prefs.contains("tuning"))
        assertEquals(D21KwsTuning.DEFAULT, D21KwsTuning.decode("garbage"))
        assertEquals(D21KwsTuning.DEFAULT, D21KwsTuning.decode("5,2"))
        assertEquals("2.0,0.25", D21KwsTuning.encode(D21KwsTuning.Tuning(2.0, 0.25)))
    }
}
