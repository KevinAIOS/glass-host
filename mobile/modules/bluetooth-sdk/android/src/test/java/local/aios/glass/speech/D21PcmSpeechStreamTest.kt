package local.aios.glass.speech

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream

class D21PcmSpeechStreamTest {
    private fun rejects(code: String, action: () -> Unit) {
        try { action(); fail("Expected $code") } catch (error: RuntimeException) { assertEquals(code, error.message) }
    }

    @Test fun validatesExplicitRawMonoPcmAndRejectsAmbiguousFormats() {
        D21PcmSpeechStream.validateContentType("audio/pcm; rate=24000; channels=1")
        D21PcmSpeechStream.validateContentType("Audio/PCM; channels=\"1\"; rate=24000")
        for (bad in listOf(null, "audio/wav", "application/json")) rejects("SPEECH_CONTENT_TYPE_NOT_PCM") {
            D21PcmSpeechStream.validateContentType(bad)
        }
        for (bad in listOf("audio/pcm", "audio/pcm;rate=16000;channels=1", "audio/pcm;rate=24000;channels=2",
            "audio/pcm;rate=24000;rate=16000;channels=1")) rejects("SPEECH_PCM_FORMAT_MISMATCH") {
            D21PcmSpeechStream.validateContentType(bad)
        }
    }

    @Test fun first300msReachesSinkBeforeEofAndArbitraryReadBoundariesPreserveAllBytes() {
        val source = ByteArray(D21PcmSpeechStream.STARTUP_BYTES + D21PcmSpeechStream.CHUNK_BYTES + 122) { (it % 251).toByte() }
        var cursor = 0; var eof = false
        val stream = object : InputStream() {
            override fun read(): Int = error("bulk reads only")
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (cursor == source.size) { eof = true; return -1 }
                val size = minOf(len, 137, source.size - cursor)
                source.copyInto(b, off, cursor, cursor + size); cursor += size
                return size
            }
        }
        val chunks = mutableListOf<ByteArray>(); val events = mutableListOf<String>()
        val total = D21PcmSpeechStream.read(stream, { true }, {
            if (chunks.isEmpty()) { assertFalse(eof); assertEquals(14400, cursor) }
            chunks.add(it)
        }, { event, _ -> events.add(event) })
        assertEquals(source.size, total)
        assertArrayEquals(source, chunks.flatMap { it.toList() }.toByteArray())
        assertEquals(listOf(14400, 3840, 122), chunks.map { it.size })
        assertEquals(1, events.count { it == "stream_first_pcm_ready" })
        assertEquals(1, events.count { it == "stream_first_non_silent_sample" })
        assertEquals("stream_first_body_byte", events.first())
        assertTrue(eof)
    }

    @Test fun shortPcmFlushesAtEofAndSilenceDoesNotInventAnAudibleTimestamp() {
        val chunks = mutableListOf<ByteArray>(); val events = mutableListOf<String>()
        val total = D21PcmSpeechStream.read(ByteArrayInputStream(ByteArray(120)), { true }, chunks::add,
            { event, _ -> events.add(event) })
        assertEquals(120, total); assertEquals(1, chunks.size)
        assertFalse(events.contains("stream_first_non_silent_sample"))
    }

    @Test fun lowLatencyEmitsFirst20msBeforeReadingSecondPacketAndPreservesOddBoundaries() {
        val source = ByteArray(2042) { (it % 127).toByte() }
        var cursor = 0
        val input = object : InputStream() {
            override fun read(): Int = error("bulk reads only")
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (cursor == source.size) return -1
                val count = minOf(137, len, source.size - cursor)
                source.copyInto(b, off, cursor, cursor + count); cursor += count
                return count
            }
        }
        val chunks = mutableListOf<ByteArray>()
        D21PcmSpeechStream.read(input, { true }, {
            if (chunks.isEmpty()) assertEquals(960, cursor)
            chunks.add(it)
        }, { _, _ -> }, startupBufferMs = 20, chunkBufferMs = 20)
        assertEquals(listOf(960, 960, 122), chunks.map { it.size })
        assertArrayEquals(source, chunks.flatMap { it.toList() }.toByteArray())
    }

    @Test fun emptyOddOversizeAndWavFailWithoutPassingInvalidDataToPlayer() {
        for ((bytes, code) in listOf(ByteArray(0) to "SPEECH_AUDIO_EMPTY", ByteArray(3) to "SPEECH_PCM_FRAME_TRUNCATED",
            "RIFF1234WAVEdata".toByteArray() to "SPEECH_WAV_IS_NOT_RAW_PCM")) {
            var wrote = false
            rejects(code) { D21PcmSpeechStream.read(ByteArrayInputStream(bytes), { true }, { wrote = true }, { _, _ -> }) }
            assertFalse(wrote)
        }
        rejects("SPEECH_AUDIO_TOO_LONG") {
            D21PcmSpeechStream.read(ByteArrayInputStream(ByteArray(122)), { true }, { fail("oversize chunk") }, { _, _ -> }, 120)
        }
    }

    @Test fun cancellationAfterReadAndBetweenChunksNeverDeliversLateSamples() {
        var current = true; var writes = 0
        val interruptedRead = object : ByteArrayInputStream(ByteArray(3840)) {
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                val count = super.read(b, off, len); current = false; return count
            }
        }
        rejects("SPEECH_CANCELLED") { D21PcmSpeechStream.read(interruptedRead, { current }, { writes++ }, { _, _ -> }) }
        assertEquals(0, writes)
        current = true
        rejects("SPEECH_CANCELLED") {
            D21PcmSpeechStream.read(ByteArrayInputStream(ByteArray(18240)), { current }, { writes++; current = false }, { _, _ -> })
        }
        assertEquals(1, writes)
    }

    private fun wav(pcm: ByteArray, rate: Int = 24_000, channels: Int = 1, extra: ByteArray = ByteArray(0)): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        fun u16(v: Int) { out.write(v and 255); out.write((v shr 8) and 255) }
        fun u32(v: Int) { u16(v and 0xffff); u16((v shr 16) and 0xffff) }
        out.write("RIFF".toByteArray()); u32(36 + extra.size + pcm.size); out.write("WAVE".toByteArray())
        out.write("fmt ".toByteArray()); u32(16); u16(1); u16(channels); u32(rate); u32(rate * 2 * channels); u16(2 * channels); u16(16)
        out.write(extra)
        out.write("data".toByteArray()); u32(pcm.size); out.write(pcm)
        return out.toByteArray()
    }

    @Test fun sampleWavYieldsItsExact24kMonoPcmAndRejectsOtherFormats() {
        val pcm = ByteArray(4800) { (it % 199).toByte() }
        assertArrayEquals(pcm, D21PcmSpeechStream.wavPcm(wav(pcm)))
        // Unknown chunks before data are skipped.
        val list = "LIST".toByteArray() + byteArrayOf(4, 0, 0, 0) + "INFO".toByteArray()
        assertArrayEquals(pcm, D21PcmSpeechStream.wavPcm(wav(pcm, extra = list)))
        rejects("SPEECH_PCM_FORMAT_MISMATCH") { D21PcmSpeechStream.wavPcm(wav(pcm, rate = 16_000)) }
        rejects("SPEECH_PCM_FORMAT_MISMATCH") { D21PcmSpeechStream.wavPcm(wav(pcm, channels = 2)) }
        rejects("SPEECH_SAMPLE_NOT_WAV") { D21PcmSpeechStream.wavPcm("<html></html>".toByteArray()) }
        rejects("SPEECH_AUDIO_EMPTY") { D21PcmSpeechStream.wavPcm(wav(ByteArray(0))) }
    }
}
