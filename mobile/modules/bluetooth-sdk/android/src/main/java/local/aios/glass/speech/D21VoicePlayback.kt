package local.aios.glass.speech

import android.content.Context
import com.mentra.bluetoothsdk.utils.audio.PcmStreamPlayer
import com.mentra.core.tts.TTSTools
import local.aios.glass.audio.SelectedBluetoothAudio
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/** Server PCM playback; the legacy local synthesis entry remains for explicit compatibility callers. */
object D21VoicePlayback {
    internal enum class StreamingBufferProfile(val startupMs: Int, val chunkMs: Int, val trackMs: Int, val preprepare: Boolean) {
        LOW_LATENCY(20, 20, 40, true),
        BUFFERED_FALLBACK(300, 80, 0, false),
    }
    // Explicit per-request rollback; no adaptive buffer expansion hides first-write latency.
    @Volatile internal var streamingBufferProfile = StreamingBufferProfile.LOW_LATENCY
    @Volatile private var epoch = 0L
    @Volatile private var token: String? = null
    @Volatile private var player: PcmStreamPlayer? = null
    @Volatile private var speechCall: Call? = null
    private class ContinuousOutput(val expected: String, val ownerEpoch: Long, val url: String,
        val credential: String, val buffering: StreamingBufferProfile) {
        var output: PcmStreamPlayer? = null
        var playbackMarked = false
        var receivedBytes = 0L
        var segments = 0L
    }
    private data class ContinuousFailure(val expected: String, val ownerEpoch: Long, val code: String)
    @Volatile private var continuousOutput: ContinuousOutput? = null
    private var continuousFailure: ContinuousFailure? = null
    private val synthesisLock = Any()
    private val prewarming = AtomicBoolean(false)
    // Redirects must never carry a paired Gateway credential to another origin.
    private val streamingClient = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS).build()

    /**
     * Keeps the speech connection to the Gateway open while the assistant is resident:
     * a tiny GET on the same client the sentences use, so the next reply never pays
     * for a new TLS handshake after the server closed an idle connection.
     */
    fun keepSpeechConnectionWarm(gatewayBaseUrl: String, gatewayToken: String): Map<String, Any> {
        if (gatewayToken.isBlank() || gatewayToken.length > 8192 || gatewayToken.any { it.isISOControl() }) {
            return mapOf("state" to "invalid")
        }
        val base = try { gatewayBaseUrl.toHttpUrl() } catch (_: Exception) { return mapOf("state" to "invalid") }
        if (base.username.isNotEmpty() || base.password.isNotEmpty() || base.query != null || base.fragment != null) {
            return mapOf("state" to "invalid")
        }
        val url = base.newBuilder().encodedPath("/v1/voice/capabilities").build()
        val started = android.os.SystemClock.elapsedRealtime()
        return try {
            streamingClient.newCall(Request.Builder().url(url).header("Authorization", "Bearer $gatewayToken").get().build())
                .execute().use { response -> mapOf("state" to if (response.isSuccessful) "warm" else "http_${response.code}",
                    "elapsedMs" to android.os.SystemClock.elapsedRealtime() - started) }
        } catch (_: Exception) {
            mapOf("state" to "failed")
        }
    }

    /** Optional IO work only: use the existing cache without generating or playing audio. */
    fun prewarm(context: Context, generation: Long): Map<String, Any> {
        fun current() = D21VoiceCapture.isActiveGeneration(generation)
        if (!current()) return mapOf("state" to "cancelled")
        if (!prewarming.compareAndSet(false, true)) return mapOf("state" to "in_progress")
        try {
            val ready = TTSTools.prepareTtsModel(File(context.filesDir, "tts_models/zh").absolutePath, ::current) { metrics ->
                D21VoiceDiagnostics.record("tts_prewarm", metrics + mapOf("generation" to generation))
            }
            return mapOf("state" to if (!current()) "cancelled" else if (ready) "ready" else "failed")
        } finally {
            prewarming.set(false)
        }
    }

    @Synchronized fun prepare(next: String) {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        require(next.isNotBlank() && next.length <= 160)
        cancel()
        token = next
    }

    @Synchronized fun cancel(interruption: Map<String, Any> = emptyMap()) {
        val cancelledToken = token
        epoch++
        token = null
        continuousOutput = null
        continuousFailure = null
        val call = speechCall
        speechCall = null
        call?.cancel()
        val active = player
        player = null
        active?.abort()
        if (interruption.isNotEmpty()) D21VoiceDiagnostics.record("interrupted", interruption +
            (active?.timingSnapshot() ?: emptyMap()) + mapOf("playbackToken" to (cancelledToken ?: ""),
                "hadActivePlayer" to (active != null), "latencyScope" to "software_abort_only_not_acoustic_silence"))
        D21VoiceCapture.setPlayback(false)
    }

    /**
     * Built-in cue PCM (16-bit mono, speech sample rate). "assistant" is the
     * system assistant's own three-note cue; every Experience shares "experience"
     * until Experiences ship their own (对话路由 §6).
     */
    internal fun earconPcm(kind: String, sampleRate: Int = D21PcmSpeechStream.SAMPLE_RATE): ByteArray {
        val notes = if (kind == "assistant") listOf(659.25 to 70, 987.77 to 70, 1318.5 to 120) else listOf(880.0 to 80, 1318.5 to 120)
        val gapMs = 15
        val total = notes.sumOf { (it.second + gapMs) * sampleRate / 1000 }
        val out = ByteArray(total * 2)
        var at = 0
        for ((frequency, ms) in notes) {
            val n = ms * sampleRate / 1000
            val fade = minOf(n / 4, sampleRate / 200)
            for (i in 0 until n) {
                val envelope = minOf(1.0, i / fade.toDouble(), (n - 1 - i) / fade.toDouble()).coerceAtLeast(0.0)
                val v = (Math.sin(2 * Math.PI * frequency * i / sampleRate) * envelope * 0.22 * 32767).toInt()
                out[at * 2] = v.toByte(); out[at * 2 + 1] = (v shr 8).toByte(); at++
            }
            at += gapMs * sampleRate / 1000
        }
        return out
    }

    /**
     * Plays a short cue under an already prepared output token, before that
     * output's first sentence. cancel()/prepare() abort it like speech.
     */
    fun playEarcon(kind: String, expected: String): Map<String, Any> {
        val ownerEpoch = synchronized(this) {
            if (token != expected) return mapOf("state" to "cancelled")
            epoch
        }
        return synchronized(synthesisLock) earcon@ {
            fun current() = !local.aios.glass.AiosRuntimeControl.isPaused() && token == expected && epoch == ownerEpoch
            var local: PcmStreamPlayer? = null
            try {
                val pcm = earconPcm(kind)
                synchronized(this) {
                    if (!current()) return@earcon mapOf("state" to "cancelled")
                    // A cue only ever precedes speech; never splice it into a running output.
                    if (continuousOutput != null || player != null) return@earcon mapOf("state" to "skipped")
                    check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                    local = PcmStreamPlayer("d21-earcon-$expected", D21PcmSpeechStream.SAMPLE_RATE, 1, 1f, requireSelectedOutput = true)
                    player = local
                    D21VoiceCapture.setPlayback(true)
                }
                val output = local!!
                val step = D21PcmSpeechStream.SAMPLE_RATE / 50 * 2
                var cursor = 0
                while (cursor < pcm.size) {
                    if (!current()) return@earcon mapOf("state" to "cancelled")
                    val end = minOf(pcm.size, cursor + step)
                    output.write(pcm.copyOfRange(cursor, end))
                    cursor = end
                }
                val duration = output.close()
                if (current()) mapOf("state" to "completed", "durationMs" to duration) else mapOf("state" to "cancelled")
            } catch (error: Exception) {
                if (!current()) mapOf("state" to "cancelled") else throw IllegalStateException(safeStreamError(error))
            } finally {
                synchronized(this) { if (player === local) { player = null; D21VoiceCapture.setPlayback(false) } }
                runCatching { local?.abort() }
            }
        }
    }

    // 「助手音色」 sample: its own token-free slot, played exactly where replies play.
    @Volatile private var sampleEpoch = 0L
    @Volatile private var samplePlayer: PcmStreamPlayer? = null
    @Volatile private var sampleCall: Call? = null
    // The Gateway may synthesize a sample on first ask (up to 20 s) before the first byte.
    private val sampleClient by lazy {
        streamingClient.newBuilder().readTimeout(30, TimeUnit.SECONDS).callTimeout(40, TimeUnit.SECONDS).build()
    }

    /**
     * Plays the Gateway's sample of [voice] on the selected glasses speaker through the same
     * PcmStreamPlayer as replies. That player asks for no audio focus, so the glasses SCO
     * capture keeps its focus and route (expo-audio took focus and broke the capture), and the
     * capture ignores the microphone meanwhile (D21VoiceCapture.setSampleOutput).
     * No glasses speaker: "no_glasses_output" (the caller plays it on the phone; nothing is capturing).
     * A reply on the speaker: "busy" (never two outputs at once). Blocks until played.
     */
    fun playSample(gatewayBaseUrl: String, gatewayToken: String, voice: String): Map<String, Any> {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        require(voice.isNotBlank() && voice.length <= 200 && voice.none { it.isISOControl() }) { "SPEECH_SAMPLE_VOICE_INVALID" }
        require(gatewayToken.isNotBlank() && gatewayToken.length <= 8192 && gatewayToken.none { it.isISOControl() }) {
            "SPEECH_GATEWAY_CREDENTIAL_INVALID"
        }
        val base = try { gatewayBaseUrl.toHttpUrl() } catch (_: Exception) { error("SPEECH_GATEWAY_URL_INVALID") }
        require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
            "SPEECH_GATEWAY_URL_INVALID"
        }
        val mine = synchronized(this) { stopSampleLocked(); ++sampleEpoch }
        fun current() = !local.aios.glass.AiosRuntimeControl.isPaused() && sampleEpoch == mine
        if (!SelectedBluetoothAudio.enabled || SelectedBluetoothAudio.sampleOutput() == null) return mapOf("state" to "no_glasses_output")
        val url = base.newBuilder().encodedPath("/v1/voice/sample").addQueryParameter("voice", voice).build()
        val call = sampleClient.newCall(Request.Builder().url(url).header("Authorization", "Bearer $gatewayToken")
            .header("Accept", "audio/wav").get().build())
        synchronized(this) {
            if (!current()) return mapOf("state" to "cancelled")
            sampleCall = call
        }
        val pcm = try {
            call.execute().use { response ->
                if (!response.isSuccessful) return mapOf("state" to "failed", "status" to response.code)
                val body = response.body ?: error("SPEECH_BODY_MISSING")
                check(body.contentLength() <= D21PcmSpeechStream.MAX_BYTES + 1024L) { "SPEECH_AUDIO_TOO_LONG" }
                D21PcmSpeechStream.wavPcm(body.bytes())
            }
        } catch (error: Exception) {
            if (!current()) return mapOf("state" to "cancelled")
            throw IllegalStateException(safeStreamError(error))
        } finally {
            synchronized(this) { if (sampleCall === call) sampleCall = null }
        }
        // Behind any reply sentence already holding the speaker; a reply arriving now waits for the sample.
        return synchronized(synthesisLock) sample@ {
            var local: PcmStreamPlayer? = null
            try {
                synchronized(this) {
                    if (!current()) return@sample mapOf("state" to "cancelled")
                    if (continuousOutput != null || player != null) return@sample mapOf("state" to "busy")
                    if (!SelectedBluetoothAudio.enabled || SelectedBluetoothAudio.sampleOutput() == null)
                        return@sample mapOf("state" to "no_glasses_output")
                    local = PcmStreamPlayer("d21-sample-$mine", D21PcmSpeechStream.SAMPLE_RATE, 1, 1f, requireSelectedOutput = true)
                    samplePlayer = local
                    D21VoiceCapture.setSampleOutput(true)
                }
                val output = local!!
                val step = D21PcmSpeechStream.SAMPLE_RATE / 50 * 2
                var cursor = 0
                while (cursor < pcm.size) {
                    if (!current()) return@sample mapOf("state" to "cancelled")
                    val end = minOf(pcm.size, cursor + step)
                    output.write(pcm.copyOfRange(cursor, end))
                    cursor = end
                }
                val duration = output.close()
                if (current()) mapOf("state" to "completed", "durationMs" to duration) else mapOf("state" to "cancelled")
            } catch (error: Exception) {
                if (!current()) mapOf("state" to "cancelled") else throw IllegalStateException(safeStreamError(error))
            } finally {
                synchronized(this) { if (samplePlayer === local && local != null) { samplePlayer = null; D21VoiceCapture.setSampleOutput(false) } }
                runCatching { local?.abort() }
            }
        }
    }

    /** Stops a sample (the page's stop button, leaving the page). Touches the capture only if one was playing. */
    @Synchronized fun stopSample() { stopSampleLocked() }

    private fun stopSampleLocked() {
        sampleEpoch++
        val call = sampleCall; sampleCall = null
        call?.cancel()
        val active = samplePlayer; samplePlayer = null
        if (active != null) {
            runCatching { active.abort() }
            D21VoiceCapture.setSampleOutput(false)
        }
    }

    private fun safeStreamError(error: Exception): String =
        error.message?.takeIf { it.matches(Regex("(?:SPEECH|VOICE|GLASSES|BLUETOOTH)_[A-Z0-9_]+")) }
            ?: "SPEECH_STREAM_FAILED"

    /** Called under this object's monitor. Keep failure terminal until prepare/cancel. */
    private fun failContinuous(expected: String, ownerEpoch: Long, code: String): Boolean {
        if (token != expected || epoch != ownerEpoch) return false
        continuousFailure = ContinuousFailure(expected, ownerEpoch, code)
        continuousOutput = null
        val call = speechCall; speechCall = null
        val active = player; player = null
        call?.cancel()
        runCatching { active?.abort() }
        D21VoiceCapture.setPlayback(false)
        return true
    }

    /**
     * Append already-public text to one output's player. HTTP requests remain serial:
     * queued means validated PCM EOF has been accepted, not that the segment played.
     * No speculative request or additional PCM cache is introduced.
     */
    fun appendStreaming(text: String, expected: String, gatewayBaseUrl: String, gatewayToken: String,
        diagnosticTrace: Map<String, Any> = D21VoiceDiagnostics.speechTrace(expected)): Map<String, Any> {
        // Capture before waiting for IO ownership so a prepare with the same token
        // cannot revive a call that was already queued under an older generation.
        val ownerEpoch = synchronized(this) {
            if (token != expected) return mapOf("state" to "cancelled")
            epoch
        }
        return synchronized(synthesisLock) streaming@ {
            fun current() = !local.aios.glass.AiosRuntimeControl.isPaused() && token == expected && epoch == ownerEpoch
            var call: Call? = null
            val started = android.os.SystemClock.elapsedRealtime()
            var firstReadyMs = 0L
            var segment = 0L
            var diagnosticSegmentMarked = false
            val timing = mapOf("generation" to (D21VoiceCapture.snapshot()["generation"] ?: 0L),
                "playbackToken" to expected, "speechRequestStartedMonotonicMs" to started,
                "latencyScope" to "native_http_and_audiotrack_not_acoustic", "transport" to "gateway_pcm_stream",
                "continuousOutput" to true) + diagnosticTrace
            fun record(event: String, fields: Map<String, Any> = emptyMap()) {
                D21VoiceDiagnostics.record(event, timing + fields + mapOf("segmentIndex" to segment,
                    "elapsedMs" to android.os.SystemClock.elapsedRealtime() - started))
            }
            try {
                if (!current()) return@streaming mapOf("state" to "cancelled")
                require(text.isNotBlank() && text.length <= 180) { "VOICE_SENTENCE_TOO_LONG" }
                require(gatewayToken.isNotBlank() && gatewayToken.length <= 8192 && gatewayToken.none { it.isISOControl() }) {
                    "SPEECH_GATEWAY_CREDENTIAL_INVALID"
                }
                val base = try { gatewayBaseUrl.toHttpUrl() } catch (_: Exception) { error("SPEECH_GATEWAY_URL_INVALID") }
                require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
                    "SPEECH_GATEWAY_URL_INVALID"
                }
                val url = base.newBuilder().encodedPath("/v1/voice/speech").build()
                val session = synchronized(this) {
                    if (!current()) return@streaming mapOf("state" to "cancelled")
                    continuousFailure?.let { check(it.expected != expected || it.ownerEpoch != ownerEpoch) { it.code } }
                    val existing = continuousOutput
                    if (existing != null) {
                        check(existing.expected == expected && existing.ownerEpoch == ownerEpoch &&
                            existing.url == url.toString() && existing.credential == gatewayToken) { "SPEECH_OUTPUT_CONTEXT_CHANGED" }
                        existing
                    } else {
                        check(player == null && speechCall == null) { "SPEECH_OUTPUT_MODE_MISMATCH" }
                        ContinuousOutput(expected, ownerEpoch, url.toString(), gatewayToken, streamingBufferProfile).also { continuousOutput = it }
                    }
                }
                segment = session.segments
                fun ownsSession() = current() && continuousOutput === session
                fun ensurePlayer(): PcmStreamPlayer {
                    check(ownsSession()) { "SPEECH_CANCELLED" }
                    check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                    return session.output ?: PcmStreamPlayer("d21-$expected", D21PcmSpeechStream.SAMPLE_RATE, 1, 1f,
                        requireSelectedOutput = true, lowLatencyBufferMs = session.buffering.trackMs) { event, fields ->
                        val firstWrite = (fields["firstAudioWriteStartedMonotonicMs"] as? Number)?.toLong() ?: 0L
                        record(event, fields + mapOf("ttsMs" to firstReadyMs) +
                            (if (firstWrite > 0) mapOf("firstAudioWriteMs" to firstWrite - started) else emptyMap()))
                    }.also { session.output = it; player = it }
                }
                val request = Request.Builder().url(url).header("Authorization", "Bearer $gatewayToken")
                    .header("Accept", "audio/pcm")
                    .post(JSONObject(mapOf("text" to text, "token" to expected)).toString()
                        .toRequestBody("application/json; charset=utf-8".toMediaType())).build()
                val requestCall = streamingClient.newCall(request)
                call = requestCall
                synchronized(this) {
                    check(ownsSession()) { "SPEECH_CANCELLED" }
                    check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                    speechCall = requestCall
                    if (session.buffering.preprepare) ensurePlayer()
                }
                D21VoiceCapture.markOutputRequested(text)
                record("stream_request_started", mapOf("bufferProfile" to session.buffering.name,
                    "startupBufferMs" to session.buffering.startupMs, "chunkBufferMs" to session.buffering.chunkMs,
                    "targetTrackBufferMs" to session.buffering.trackMs))
                val received = requestCall.execute().use { response ->
                    check(response.isSuccessful) { "SPEECH_HTTP_${response.code}" }
                    D21PcmSpeechStream.validateContentType(response.header("Content-Type"))
                    val body = response.body ?: error("SPEECH_BODY_MISSING")
                    check(body.contentLength() <= D21PcmSpeechStream.MAX_BYTES) { "SPEECH_AUDIO_TOO_LONG" }
                    record("stream_response_headers")
                    D21PcmSpeechStream.read(body.byteStream(), ::ownsSession, chunk = { pcm ->
                        val output = synchronized(this) {
                            val ready = ensurePlayer()
                            if (!session.playbackMarked) { D21VoiceCapture.setPlayback(true); session.playbackMarked = true }
                            ready
                        }
                        check(ownsSession()) { "SPEECH_CANCELLED" }
                        // Keep the existing bounded player queue/backpressure; no second buffer.
                        if (!diagnosticSegmentMarked && diagnosticTrace.isNotEmpty()) {
                            diagnosticSegmentMarked = true
                            output.markDiagnosticSegment(diagnosticTrace + mapOf("speechRequestStartedMonotonicMs" to started))
                        }
                        output.write(pcm)
                    }, event = { event, fields ->
                        if (event == "stream_first_pcm_ready") firstReadyMs = android.os.SystemClock.elapsedRealtime() - started
                        record(event, fields)
                    }, startupBufferMs = session.buffering.startupMs, chunkBufferMs = session.buffering.chunkMs)
                }
                synchronized(this) {
                    if (speechCall === requestCall) speechCall = null
                    if (!ownsSession()) return@streaming mapOf("state" to "cancelled")
                    session.receivedBytes += received
                    session.segments++
                    record("stream_segment_queued", mapOf("receivedBytes" to received, "ttsMs" to firstReadyMs))
                    mapOf("state" to "queued", "ttsMs" to firstReadyMs, "receivedBytes" to received,
                        "streaming" to true, "continuousOutput" to true)
                }
            } catch (error: Exception) {
                val code = safeStreamError(error)
                if (synchronized(this) { failContinuous(expected, ownerEpoch, code) }) {
                    record("stream_failed", mapOf("error" to code))
                    throw IllegalStateException(code)
                }
                record("stream_cancelled")
                mapOf("state" to "cancelled")
            } finally {
                call?.cancel()
                synchronized(this) { if (speechCall === call) speechCall = null }
            }
        }
    }

    /** Only finish reports completed, after the shared AudioTrack has drained. */
    fun finishStreaming(expected: String): Map<String, Any> {
        val ownerEpoch = synchronized(this) {
            if (token != expected) return mapOf("state" to "cancelled")
            epoch
        }
        return synchronized(synthesisLock) finishing@ {
            fun current() = !local.aios.glass.AiosRuntimeControl.isPaused() && token == expected && epoch == ownerEpoch
            try {
                val session = synchronized(this) {
                    if (!current()) return@finishing mapOf("state" to "cancelled")
                    continuousFailure?.let { check(it.expected != expected || it.ownerEpoch != ownerEpoch) { it.code } }
                    continuousOutput ?: error("SPEECH_OUTPUT_MISSING")
                }
                check(session.expected == expected && session.ownerEpoch == ownerEpoch) { "SPEECH_OUTPUT_CONTEXT_CHANGED" }
                val duration = session.output?.close() ?: error("SPEECH_AUDIO_EMPTY")
                synchronized(this) {
                    if (!current() || continuousOutput !== session) return@finishing mapOf("state" to "cancelled")
                    continuousOutput = null
                    player = null
                    // Retire the output so late append/finish calls cannot reopen it.
                    token = null; epoch++
                    D21VoiceCapture.setPlayback(false)
                    D21VoiceDiagnostics.record("stream_playback_complete", mapOf("playbackToken" to expected,
                        "receivedBytes" to session.receivedBytes, "segments" to session.segments,
                        "durationMs" to duration, "continuousOutput" to true,
                        "latencyScope" to "native_http_and_audiotrack_not_acoustic"))
                    mapOf("state" to "completed", "durationMs" to duration, "receivedBytes" to session.receivedBytes,
                        "streaming" to true, "continuousOutput" to true, "fullDuplexVerified" to false,
                        "aecEnabled" to SelectedBluetoothAudio.aecEnabled)
                }
            } catch (error: Exception) {
                val code = safeStreamError(error)
                if (synchronized(this) { failContinuous(expected, ownerEpoch, code) }) throw IllegalStateException(code)
                mapOf("state" to "cancelled")
            }
        }
    }

    /** Native HTTP streaming avoids React Native fetch implementations that buffer entire bodies. */
    fun speakStreaming(text: String, expected: String, gatewayBaseUrl: String, gatewayToken: String,
        diagnosticTrace: Map<String, Any> = D21VoiceDiagnostics.speechTrace(expected)): Map<String, Any> =
        synchronized(synthesisLock) streaming@ {
            require(text.isNotBlank() && text.length <= 180) { "VOICE_SENTENCE_TOO_LONG" }
            val ownerEpoch = synchronized(this) {
                if (token != expected) return@streaming mapOf("state" to "cancelled")
                check(continuousOutput == null && continuousFailure == null) { "SPEECH_OUTPUT_MODE_MISMATCH" }
                epoch
            }
            val buffering = streamingBufferProfile
            require(gatewayToken.isNotBlank() && gatewayToken.length <= 8192 && gatewayToken.none { it.isISOControl() }) {
                "SPEECH_GATEWAY_CREDENTIAL_INVALID"
            }
            val base = try { gatewayBaseUrl.toHttpUrl() } catch (_: Exception) { error("SPEECH_GATEWAY_URL_INVALID") }
            require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
                "SPEECH_GATEWAY_URL_INVALID"
            }
            val url = base.newBuilder().encodedPath("/v1/voice/speech").build()
            val request = Request.Builder().url(url).header("Authorization", "Bearer $gatewayToken")
                .header("Accept", "audio/pcm")
                .post(JSONObject(mapOf("text" to text, "token" to expected)).toString()
                    .toRequestBody("application/json; charset=utf-8".toMediaType())).build()
            val call = streamingClient.newCall(request)
            val started = android.os.SystemClock.elapsedRealtime()
            val timing = mapOf("generation" to (D21VoiceCapture.snapshot()["generation"] ?: 0L),
                "playbackToken" to expected, "speechRequestStartedMonotonicMs" to started,
                "latencyScope" to "native_http_and_audiotrack_not_acoustic", "transport" to "gateway_pcm_stream",
                "bufferProfile" to buffering.name, "startupBufferMs" to buffering.startupMs,
                "chunkBufferMs" to buffering.chunkMs, "targetTrackBufferMs" to buffering.trackMs) + diagnosticTrace
            var localPlayer: PcmStreamPlayer? = null
            var firstReadyMs = 0L
            var receivedBytes = 0
            fun record(event: String, fields: Map<String, Any> = emptyMap()) {
                D21VoiceDiagnostics.record(event, timing + fields + mapOf("elapsedMs" to android.os.SystemClock.elapsedRealtime() - started))
            }
            fun current() = !local.aios.glass.AiosRuntimeControl.isPaused() && token == expected && epoch == ownerEpoch
            // The opt-in player constructor starts preparation on its own feeder thread.
            // Publishing it before HTTP begins lets cancellation abort preparation too.
            fun createPlayer(): PcmStreamPlayer = PcmStreamPlayer("d21-$expected", D21PcmSpeechStream.SAMPLE_RATE, 1, 1f,
                requireSelectedOutput = true, lowLatencyBufferMs = buffering.trackMs) { event, fields ->
                val firstWrite = (fields["firstAudioWriteStartedMonotonicMs"] as? Number)?.toLong() ?: 0L
                record(event, fields + mapOf("ttsMs" to firstReadyMs) +
                    (if (firstWrite > 0) mapOf("firstAudioWriteMs" to firstWrite - started) else emptyMap()))
            }
            var playbackMarked = false
            var diagnosticSegmentMarked = false
            try {
                synchronized(this) {
                    if (!current()) return@synchronized
                    check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                    speechCall = call
                    if (buffering.preprepare) {
                        localPlayer = createPlayer()
                        player = localPlayer
                    }
                }
                if (!current()) return@streaming mapOf("state" to "cancelled")
                D21VoiceCapture.markOutputRequested(text)
                record("stream_request_started")
                call.execute().use { response ->
                    check(response.isSuccessful) { "SPEECH_HTTP_${response.code}" }
                    D21PcmSpeechStream.validateContentType(response.header("Content-Type"))
                    val body = response.body ?: error("SPEECH_BODY_MISSING")
                    check(body.contentLength() <= D21PcmSpeechStream.MAX_BYTES) { "SPEECH_AUDIO_TOO_LONG" }
                    record("stream_response_headers")
                    receivedBytes = D21PcmSpeechStream.read(body.byteStream(), ::current, chunk = { pcm ->
                        synchronized(this) {
                            check(current()) { "SPEECH_CANCELLED" }
                            if (localPlayer == null) {
                                check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                                localPlayer = createPlayer()
                                player = localPlayer
                            }
                            if (!playbackMarked) { D21VoiceCapture.setPlayback(true); playbackMarked = true }
                        }
                        check(current()) { "SPEECH_CANCELLED" }
                        if (!diagnosticSegmentMarked && diagnosticTrace.isNotEmpty()) {
                            diagnosticSegmentMarked = true
                            localPlayer!!.markDiagnosticSegment(diagnosticTrace + mapOf("speechRequestStartedMonotonicMs" to started))
                        }
                        localPlayer!!.write(pcm)
                    }, event = { event, fields ->
                        if (event == "stream_first_pcm_ready") firstReadyMs = android.os.SystemClock.elapsedRealtime() - started
                        record(event, fields)
                    }, startupBufferMs = buffering.startupMs, chunkBufferMs = buffering.chunkMs)
                }
                synchronized(this) { if (speechCall === call) speechCall = null }
                check(current()) { "SPEECH_CANCELLED" }
                val duration = localPlayer?.close() ?: error("SPEECH_AUDIO_EMPTY")
                if (!current()) mapOf("state" to "cancelled") else {
                    record("stream_playback_complete", mapOf("receivedBytes" to receivedBytes, "durationMs" to duration))
                    mapOf("state" to "completed", "ttsMs" to firstReadyMs, "durationMs" to duration,
                        "receivedBytes" to receivedBytes, "streaming" to true,
                        "fullDuplexVerified" to false, "aecEnabled" to SelectedBluetoothAudio.aecEnabled)
                }
            } catch (error: Exception) {
                if (!current()) {
                    record("stream_cancelled")
                    mapOf("state" to "cancelled")
                } else {
                    // Do not expose OkHttp exception details, which may contain the Gateway URL.
                    val code = error.message?.takeIf { it.matches(Regex("(?:SPEECH|GLASSES|BLUETOOTH)_[A-Z0-9_]+")) }
                        ?: "SPEECH_STREAM_FAILED"
                    record("stream_failed", mapOf("error" to code))
                    throw IllegalStateException(code)
                }
            } finally {
                call.cancel()
                synchronized(this) {
                    if (speechCall === call) speechCall = null
                    if (player === localPlayer) { player = null; D21VoiceCapture.setPlayback(false) }
                }
                runCatching { localPlayer?.abort() }
            }
        }

    fun speak(context: Context, text: String, expected: String,
        diagnosticTrace: Map<String, Any> = D21VoiceDiagnostics.speechTrace(expected)): Map<String, Any> {
        val lockRequested = android.os.SystemClock.elapsedRealtime()
        return synchronized(synthesisLock) synthesis@ {
            val lockAcquired = android.os.SystemClock.elapsedRealtime()
            require(text.isNotBlank() && text.length <= 180) { "VOICE_SENTENCE_TOO_LONG" }
            if (token != expected) return@synthesis mapOf("state" to "cancelled")
            check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
            val file = File(context.cacheDir, "d21-melo-sentence.wav")
            var localPlayer: PcmStreamPlayer? = null
            val started = android.os.SystemClock.elapsedRealtime()
            val generation = D21VoiceCapture.snapshot()["generation"] ?: 0L
            val timing = mapOf("generation" to generation, "playbackToken" to expected, "synthesisStartedMonotonicMs" to started,
                "synthesisLockWaitMs" to lockAcquired - lockRequested) + diagnosticTrace
            var synthesisMetrics: Map<String, Any> = emptyMap()
            var summaryRecorded = false
            var readStarted = 0L
            var readCompleted = 0L
            fun measuredFields(): Map<String, Any> {
                if (readStarted == 0L) return synthesisMetrics
                val readMs = (if (readCompleted > 0L) readCompleted else android.os.SystemClock.elapsedRealtime()) - readStarted
                return synthesisMetrics + mapOf("readValidateMs" to readMs,
                    "saveReadMs" to ((synthesisMetrics["saveMs"] as? Number)?.toLong() ?: 0L) + readMs)
            }
            try {
                check(TTSTools.generateTtsAudio(context, text, File(context.filesDir, "tts_models/zh").absolutePath, file.absolutePath, 0, 1f,
                    diagnostics = { synthesisMetrics = it })) { "MELO_TTS_FAILED" }
                if (token != expected) return@synthesis mapOf("state" to "cancelled")
                readStarted = android.os.SystemClock.elapsedRealtime()
                check(file.length() in 44..8_000_000) { "MELO_WAV_SIZE_INVALID" }
                val wav = file.readBytes()
                val buffer = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
                check(String(wav, 0, 4, Charsets.US_ASCII) == "RIFF" && String(wav, 8, 4, Charsets.US_ASCII) == "WAVE") { "MELO_WAV_INVALID" }
                var offset = 12; var sampleRate = 0; var dataStart = 0; var dataLength = 0
                while (offset + 8 <= wav.size) {
                    val length = buffer.getInt(offset + 4)
                    check(length >= 0 && length <= wav.size - offset - 8) { "MELO_WAV_CHUNK_INVALID" }
                    when (String(wav, offset, 4, Charsets.US_ASCII)) {
                        "fmt " -> {
                            check(length >= 16 && buffer.getShort(offset + 8).toInt() == 1 && buffer.getShort(offset + 10).toInt() == 1 && buffer.getShort(offset + 22).toInt() == 16) { "MELO_WAV_FORMAT_UNSUPPORTED" }
                            sampleRate = buffer.getInt(offset + 12)
                        }
                        "data" -> { dataStart = offset + 8; dataLength = length }
                    }
                    offset += 8 + length + length % 2
                }
                check(sampleRate in 8000..48000 && dataStart > 0 && dataLength > 0 && dataLength % 2 == 0) { "MELO_WAV_PCM_MISSING" }
                readCompleted = android.os.SystemClock.elapsedRealtime()
                val ttsMs = android.os.SystemClock.elapsedRealtime() - started
                val playbackTiming = timing + measuredFields()
                D21VoiceDiagnostics.record("tts_ready", playbackTiming + mapOf("ttsMs" to ttsMs,
                    "synthesisCompletedMonotonicMs" to android.os.SystemClock.elapsedRealtime()))
                summaryRecorded = true
                synchronized(this) prepare@ {
                    if (token != expected) return@prepare
                    check(SelectedBluetoothAudio.enabled && SelectedBluetoothAudio.output() != null) { "GLASSES_SPEAKER_REQUIRED" }
                    localPlayer = PcmStreamPlayer("d21-$expected", sampleRate, 1, 1f, requireSelectedOutput = true) { event, playerTiming ->
                        val firstWrite = playerTiming["firstAudioWriteStartedMonotonicMs"] as? Long ?: 0L
                        D21VoiceDiagnostics.record(event, playbackTiming + playerTiming + mapOf("ttsMs" to ttsMs) +
                            (if (firstWrite > 0) mapOf("firstAudioWriteMs" to firstWrite - started) else emptyMap()))
                    }
                    player = localPlayer
                    D21VoiceCapture.setPlayback(true)
                }
                val output = localPlayer ?: return@synthesis mapOf("state" to "cancelled")
                var cursor = dataStart
                while (cursor < dataStart + dataLength) {
                    if (token != expected) return@synthesis mapOf("state" to "cancelled")
                    val n = minOf(sampleRate / 5 * 2, dataStart + dataLength - cursor)
                    output.write(wav.copyOfRange(cursor, cursor + n))
                    cursor += n
                }
                val duration = output.close()
                if (token != expected) mapOf("state" to "cancelled")
                else mapOf("state" to "completed", "ttsMs" to ttsMs, "durationMs" to duration,
                    "fullDuplexVerified" to false, "aecEnabled" to SelectedBluetoothAudio.aecEnabled)
            } catch (error: Exception) {
                if (token != expected) mapOf("state" to "cancelled") else throw error
            } finally {
                if (!summaryRecorded && synthesisMetrics.isNotEmpty()) {
                    D21VoiceDiagnostics.record("tts_synthesis", timing + measuredFields() + mapOf(
                        "audioValidated" to false, "cancelledBeforePlayback" to (token != expected)))
                }
                synchronized(this) {
                    if (player === localPlayer) { player = null; D21VoiceCapture.setPlayback(false) }
                }
                runCatching { localPlayer?.abort() }
                file.delete()
            }
        }
    }
}
