package local.aios.glass.speech

import java.io.InputStream

/** Bounded raw PCM framing; the D21 caller explicitly selects its startup and chunk sizes. */
internal object D21PcmSpeechStream {
    const val SAMPLE_RATE = 24_000
    const val STARTUP_BYTES = SAMPLE_RATE * 2 * 300 / 1000
    const val CHUNK_BYTES = SAMPLE_RATE * 2 * 80 / 1000
    const val MAX_BYTES = SAMPLE_RATE * 2 * 60

    fun validateContentType(value: String?) {
        val parts = value?.lowercase()?.split(';')?.map(String::trim).orEmpty()
        require(parts.firstOrNull() == "audio/pcm") { "SPEECH_CONTENT_TYPE_NOT_PCM" }
        val parameters = parts.drop(1).mapNotNull {
            val pair = it.split('=', limit = 2)
            if (pair.size == 2) pair[0].trim() to pair[1].trim().trim('"') else null
        }.groupBy({ it.first }, { it.second })
        require(parameters["rate"] == listOf("24000") && parameters["channels"] == listOf("1")) {
            "SPEECH_PCM_FORMAT_MISMATCH"
        }
    }

    /**
     * The PCM inside the Gateway's 「助手音色」 sample WAV (GET /v1/voice/sample): exactly
     * 16-bit mono at [SAMPLE_RATE], like every reply; anything else is rejected, never resampled.
     */
    fun wavPcm(wav: ByteArray): ByteArray {
        fun text(at: Int) = String(wav, at, 4, Charsets.US_ASCII)
        fun u16(at: Int) = (wav[at].toInt() and 255) or ((wav[at + 1].toInt() and 255) shl 8)
        fun u32(at: Int) = u16(at).toLong() or (u16(at + 2).toLong() shl 16)
        require(wav.size >= 12 && text(0) == "RIFF" && text(8) == "WAVE") { "SPEECH_SAMPLE_NOT_WAV" }
        var cursor = 12
        var format = false
        while (cursor + 8 <= wav.size) {
            val id = text(cursor)
            val size = u32(cursor + 4)
            val body = cursor + 8
            if (id == "fmt ") {
                require(size >= 16 && body + 16 <= wav.size) { "SPEECH_SAMPLE_NOT_WAV" }
                require(u16(body) == 1 && u16(body + 2) == 1 && u32(body + 4) == SAMPLE_RATE.toLong() && u16(body + 14) == 16) {
                    "SPEECH_PCM_FORMAT_MISMATCH"
                }
                format = true
            } else if (id == "data") {
                require(format) { "SPEECH_SAMPLE_NOT_WAV" }
                val end = minOf(wav.size.toLong(), body + size).toInt()
                val length = (end - body) and 1.inv()
                require(length >= 2) { "SPEECH_AUDIO_EMPTY" }
                require(length <= MAX_BYTES) { "SPEECH_AUDIO_TOO_LONG" }
                return wav.copyOfRange(body, body + length)
            }
            cursor = (body + size + (size and 1L)).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        }
        error("SPEECH_SAMPLE_NOT_WAV")
    }

    /** Each chunk is owned by the consumer. No PCM or text enters diagnostics. */
    fun read(
        input: InputStream,
        isCurrent: () -> Boolean,
        chunk: (ByteArray) -> Unit,
        event: (String, Map<String, Any>) -> Unit,
        maxBytes: Int = MAX_BYTES,
        startupBufferMs: Int = 300,
        chunkBufferMs: Int = 80,
    ): Int {
        require(maxBytes in 2..MAX_BYTES) { "SPEECH_PCM_LIMIT_INVALID" }
        require(startupBufferMs in 20..500 && chunkBufferMs in 20..200) { "SPEECH_PCM_BUFFER_INVALID" }
        val startupBytes = SAMPLE_RATE * 2 * startupBufferMs / 1000
        val chunkBytes = SAMPLE_RATE * 2 * chunkBufferMs / 1000
        var total = 0
        var pending = 0
        var firstChunk = true
        var nonSilent = false
        var scannedBytes = 0
        val buffer = ByteArray(maxOf(startupBytes, chunkBytes))
        fun current() { check(isCurrent()) { "SPEECH_CANCELLED" } }
        fun emit() {
            if (pending == 0) return
            check(pending % 2 == 0) { "SPEECH_PCM_FRAME_TRUNCATED" }
            if (firstChunk) {
                check(!(pending >= 12 && String(buffer, 0, 4, Charsets.US_ASCII) == "RIFF" &&
                    String(buffer, 8, 4, Charsets.US_ASCII) == "WAVE")) { "SPEECH_WAV_IS_NOT_RAW_PCM" }
                event("stream_first_pcm_ready", mapOf("receivedBytes" to total, "startupBufferMs" to pending * 1000 / (SAMPLE_RATE * 2)))
                firstChunk = false
            }
            current()
            chunk(buffer.copyOf(pending))
            pending = 0
            scannedBytes = 0
        }
        while (true) {
            current()
            val target = if (firstChunk) startupBytes else chunkBytes
            val count = input.read(buffer, pending, target - pending)
            current()
            if (count == -1) break
            check(count > 0) { "SPEECH_PCM_EMPTY_READ" }
            if (total == 0) event("stream_first_body_byte", emptyMap())
            total += count
            check(total <= maxBytes) { "SPEECH_AUDIO_TOO_LONG" }
            pending += count
            if (!nonSilent) {
                // Inspect complete samples on receipt, before waiting for the startup buffer.
                for (offset in scannedBytes until pending - 1 step 2) {
                    val sample = ((buffer[offset].toInt() and 255) or (buffer[offset + 1].toInt() shl 8)).toShort().toInt()
                    if (kotlin.math.abs(sample) >= 32) {
                        nonSilent = true
                        event("stream_first_non_silent_sample", mapOf("receivedBytes" to total,
                            "sampleOffset" to (total - pending + offset) / 2, "absolutePcmThreshold" to 32))
                        break
                    }
                }
                scannedBytes = pending - pending % 2
            }
            if (pending == target) emit()
        }
        check(total > 0) { "SPEECH_AUDIO_EMPTY" }
        check(total % 2 == 0) { "SPEECH_PCM_FRAME_TRUNCATED" }
        event("stream_body_complete", mapOf("receivedBytes" to total, "audioDurationMs" to total * 1000L / (SAMPLE_RATE * 2)))
        emit()
        current()
        return total
    }
}
