package local.aios.glass.speech

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioRecord
import android.os.Build
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Default-off debug tap of the exact PCM the KWS worker dequeues (16 kHz mono s16le),
 * written to files/aios-debug/kws-<time>.wav plus a .json sidecar with per-second
 * level, route and KWS results. At most 60 s; held in memory and written on stop so
 * the worker never does file IO.
 *
 * "pathSeconds" adds one wall-clock sample per second of the glasses audio path (SCO
 * audio state, communication device, audio mode, AudioRecord state and read bytes,
 * other recording clients, wear state, capture route) so "the user spoke but the WAV is
 * all zeros" can be told apart from "no PCM arrived at all".
 */
internal object D21KwsDebugCapture {
    const val MAX_SECONDS = 60
    const val SAMPLE_RATE = 16000
    const val TAG = "AIOS_D21_KWS_DEBUG"
    const val DIR = "aios-debug"

    /** Canonical 44-byte PCM WAV header. */
    fun wavHeader(dataBytes: Int, sampleRate: Int = SAMPLE_RATE, channels: Int = 1, bitsPerSample: Int = 16): ByteArray {
        val header = ByteArray(44)
        fun ascii(at: Int, text: String) { text.forEachIndexed { i, c -> header[at + i] = c.code.toByte() } }
        fun int32(at: Int, value: Int) { for (i in 0 until 4) header[at + i] = (value ushr (8 * i)).toByte() }
        fun int16(at: Int, value: Int) { header[at] = value.toByte(); header[at + 1] = (value ushr 8).toByte() }
        val blockAlign = channels * bitsPerSample / 8
        ascii(0, "RIFF"); int32(4, 36 + dataBytes); ascii(8, "WAVE")
        ascii(12, "fmt "); int32(16, 16); int16(20, 1); int16(22, channels)
        int32(24, sampleRate); int32(28, sampleRate * blockAlign); int16(32, blockAlign); int16(34, bitsPerSample)
        ascii(36, "data"); int32(40, dataBytes)
        return header
    }

    /** Where the PCM came from, as last reported by SelectedBluetoothAudio's capture loop. */
    data class Source(val route: String, val sampleRate: Int, val routedDeviceType: Int, val audioSource: String)

    class Second(val index: Int) {
        var samples = 0
        var sumSquares = 0.0
        var peak = 0
        var kwsFedSamples = 0
        var kwsDecodes = 0
        var chunks = 0
        var zeroChunks = 0
        /** Latest wall-clock audio-path sample when this second's audio arrived. */
        var path: JSONObject? = null
        val hits = ArrayList<String>()
        val routes = LinkedHashSet<String>()
        var source: Source? = null
        val rms: Double get() = if (samples == 0) 0.0 else Math.sqrt(sumSquares / samples) / 32768.0
        val peakFraction: Double get() = peak / 32768.0
    }

    /** Splits the captured samples into whole seconds of audio (not wall clock). */
    class Accumulator(private val sampleRate: Int = SAMPLE_RATE) {
        val seconds = ArrayList<Second>()
        var current = Second(0); private set
        var totalSamples = 0L; private set

        fun feed(pcm: ByteArray, length: Int, kwsFed: Boolean, source: Source?) {
            if (length >= 2) {
                // The chunk counts in the second where it starts.
                val second = if (current.samples == sampleRate) null else current
                val zero = allZero(pcm, length)
                if (second != null) { second.chunks++; if (zero) second.zeroChunks++ }
                else pendingChunk = if (zero) 2 else 1
            }
            var at = 0
            while (at + 1 < length) {
                if (current.samples == sampleRate) {
                    seconds.add(current); current = Second(current.index + 1)
                    if (pendingChunk > 0) { current.chunks++; if (pendingChunk == 2) current.zeroChunks++; pendingChunk = 0 }
                }
                val value = ((pcm[at].toInt() and 255) or (pcm[at + 1].toInt() shl 8)).toShort().toInt()
                current.samples++; current.sumSquares += value.toDouble() * value
                val magnitude = if (value < 0) -value else value
                if (magnitude > current.peak) current.peak = magnitude
                if (kwsFed) current.kwsFedSamples++
                if (source != null) { current.source = source; current.routes.add(source.route) }
                totalSamples++
                at += 2
            }
        }

        private var pendingChunk = 0

        fun all(): List<Second> = if (current.samples > 0) seconds + current else seconds.toList()
    }

    fun allZero(pcm: ByteArray, length: Int): Boolean {
        for (i in 0 until minOf(length, pcm.size)) if (pcm[i].toInt() != 0) return false
        return true
    }

    /**
     * AudioRecord.read results between two wall-clock samples, fed by the capture loops
     * (any thread, under the caller's lock). Separates "read returned nothing" from
     * "read returned zeros".
     */
    class ReadStats {
        var reads = 0; private set
        var emptyReads = 0; private set
        var dataReads = 0; private set
        var zeroDataReads = 0; private set
        var bytes = 0L; private set
        var recordingState = -1; private set
        var sessionId = 0; private set
        var errors = 0; private set

        fun feed(pcm: ByteArray, count: Int, recordingState: Int, sessionId: Int) {
            reads++; this.recordingState = recordingState; this.sessionId = sessionId
            when {
                count < 0 -> errors++
                count == 0 -> emptyReads++
                else -> { dataReads++; bytes += count; if (allZero(pcm, count)) zeroDataReads++ }
            }
        }

        /** This interval's counters; resets them but keeps the latest recorder state. */
        fun roll(): Map<String, Any> {
            val result = mapOf("readCalls" to reads, "readBytes" to bytes, "emptyReads" to emptyReads,
                "dataReads" to dataReads, "zeroDataReads" to zeroDataReads, "readErrors" to errors,
                "zeroChunkRatio" to if (dataReads == 0) -1.0 else Math.round(zeroDataReads * 1000.0 / dataReads) / 1000.0,
                "recordingState" to recordingState,
                "audioRecordRecording" to when (recordingState) { -1 -> "unknown"; AudioRecord.RECORDSTATE_RECORDING -> "true"; else -> "false" })
            reads = 0; emptyReads = 0; dataReads = 0; zeroDataReads = 0; bytes = 0; errors = 0
            return result
        }
    }

    fun scoStateName(state: Int): String = when (state) {
        AudioManager.SCO_AUDIO_STATE_CONNECTED -> "connected"
        AudioManager.SCO_AUDIO_STATE_CONNECTING -> "connecting"
        AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> "disconnected"
        AudioManager.SCO_AUDIO_STATE_ERROR -> "error"
        else -> "unknown"
    }

    private fun dbfs(fraction: Double): Double =
        if (fraction <= 0.0) -120.0 else Math.round(20 * Math.log10(fraction) * 10) / 10.0

    fun secondJson(second: Second, sampleRate: Int = SAMPLE_RATE): JSONObject = JSONObject().apply {
        put("second", second.index)
        put("samples", second.samples)
        put("rms", Math.round(second.rms * 100000) / 100000.0)
        put("rmsDbfs", dbfs(second.rms))
        put("peak", second.peak)
        put("peakDbfs", dbfs(second.peakFraction))
        put("kwsFedMs", second.kwsFedSamples * 1000L / sampleRate)
        put("route", second.source?.route ?: "unknown")
        put("routes", JSONArray(second.routes.toList()))
        put("audioRecordSampleRate", second.source?.sampleRate ?: 0)
        put("routedDeviceType", second.source?.routedDeviceType ?: -1)
        put("audioSource", second.source?.audioSource ?: "unknown")
        put("chunks", second.chunks)
        put("zeroChunks", second.zeroChunks)
        put("zeroChunkRatio", if (second.chunks == 0) -1.0 else Math.round(second.zeroChunks * 1000.0 / second.chunks) / 1000.0)
        second.path?.let { put("path", it) }
        put("kwsDecodes", second.kwsDecodes)
        put("kwsHits", JSONArray(second.hits))
        // sherpa-onnx 1.13.2 KeywordSpotterResult exposes keyword/tokens/timestamps, no score.
        put("kwsScoreAvailable", false)
    }

    private class Session(val wav: File, val json: File, val maxBytes: Int, val requestedSeconds: Int,
        val startedWallMs: Long, val meta: JSONObject, val generation: Long) {
        val pcm = ByteArrayOutputStream(maxBytes)
        val stats = Accumulator()
        val events = JSONArray()
        val pathSeconds = JSONArray()
    }

    private val lock = Any()
    private var session: Session? = null
    private var generation = 0L
    private var appContext: Context? = null
    @Volatile var active = false; private set
    @Volatile private var source: Source? = null
    private val readLock = Any()
    private val reads = ReadStats()
    @Volatile private var latestPath: JSONObject? = null
    @Volatile private var scoState = -2
    @Volatile private var scoChanges = 0
    private var scoReceiver: BroadcastReceiver? = null

    /** Capture loops call this after every AudioRecord.read while [active]. */
    fun noteRead(pcm: ByteArray, count: Int, recordingState: Int, sessionId: Int) {
        if (!active) return
        synchronized(readLock) { reads.feed(pcm, count, recordingState, sessionId) }
    }

    private fun registerSco(context: Context) {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, intent: Intent?) {
                val state = intent?.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -2) ?: return
                // The sticky replay at registration is the current value, not a change.
                if (!isInitialStickyBroadcast && state != scoState) scoChanges++
                scoState = state
            }
        }
        val filter = IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
        runCatching {
            if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            else context.registerReceiver(receiver, filter)
            scoReceiver = receiver
        }
    }

    private fun unregisterSco(context: Context?) {
        val receiver = scoReceiver ?: return
        scoReceiver = null
        runCatching { context?.unregisterReceiver(receiver) }
    }

    /** One wall-clock sample of the audio path; read counters cover the second since the last one. */
    private fun samplePath(context: Context, wallSecond: Int, audioMs: Long): JSONObject {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val read = synchronized(readLock) { reads.roll() to reads.sessionId }
        val changes = scoChanges.also { scoChanges = 0 }
        val path = linkedMapOf<String, Any>("wallSecond" to wallSecond, "audioMs" to audioMs,
            "scoAudioState" to scoStateName(scoState), "scoAudioStateChanged" to (changes > 0), "scoAudioStateChanges" to changes,
            "audioMode" to audio.mode, "bluetoothScoOn" to runCatching { @Suppress("DEPRECATION") audio.isBluetoothScoOn }.getOrDefault(false),
            "microphoneMute" to audio.isMicrophoneMute)
        if (Build.VERSION.SDK_INT >= 31) path["communicationDeviceType"] = runCatching { audio.communicationDevice?.type }.getOrNull() ?: -1
        path += read.first
        val configs = runCatching { audio.activeRecordingConfigurations }.getOrDefault(emptyList())
        val own = read.second
        val others = configs.filter { own == 0 || it.clientAudioSessionId != own }
        path["otherRecordingClients"] = others.size
        if (Build.VERSION.SDK_INT >= 29) {
            path["otherRecordingSilenced"] = others.count { it.isClientSilenced }
            path["ownClientSilenced"] = configs.firstOrNull { own != 0 && it.clientAudioSessionId == own }?.isClientSilenced?.toString() ?: "unknown"
            path["otherRecordingSources"] = others.map { it.clientAudioSource }.joinToString(",")
        }
        val route = runCatching { local.aios.glass.audio.SelectedBluetoothAudio.routeDiagnostics() }.getOrDefault(emptyMap())
        for (key in listOf("route", "routeReason", "source", "glassesDonState", "glassesHingeState")) path[key] = route[key] ?: "unknown"
        return JSONObject(path as Map<*, *>)
    }

    /** Capture loops call this only while [active], right before handing the chunk to D21VoiceCapture. */
    fun noteSource(route: String, sampleRate: Int, routedDeviceType: Int, audioSource: String) {
        val next = Source(route, sampleRate, routedDeviceType, audioSource)
        if (next != source) source = next
    }

    fun start(context: Context, seconds: Int): Map<String, Any> {
        stop("restarted")
        val duration = seconds.coerceIn(1, MAX_SECONDS)
        val dir = File(context.filesDir, DIR).apply { mkdirs() }
        val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT).format(Date())
        val wav = File(dir, "kws-$stamp.wav")
        val json = File(dir, "kws-$stamp.json")
        val meta = JSONObject().apply {
            put("format", "wav pcm_s16le 16000 Hz mono; bytes identical to the KWS worker's dequeued chunks")
            put("tap", "D21VoiceCapture worker after dequeue, before playback gate and KWS/ASR")
            put("requestedSeconds", duration)
            put("startedAtMs", System.currentTimeMillis())
            put("startedMonotonicMs", SystemClock.elapsedRealtime())
            put("audioAtStart", JSONObject(audioInfo(context)))
            put("voiceAtStart", JSONObject(runCatching { D21VoiceCapture.snapshot() }.getOrDefault(emptyMap())))
        }
        val gen: Long
        synchronized(lock) {
            appContext = context.applicationContext
            gen = ++generation
            session = Session(wav, json, duration * SAMPLE_RATE * 2, duration, System.currentTimeMillis(), meta, gen)
            source = null
            latestPath = null
            active = true
        }
        synchronized(readLock) { reads.roll() }
        scoChanges = 0; scoState = -2
        unregisterSco(context.applicationContext); registerSco(context.applicationContext)
        // One audio-path sample per wall-clock second while this session records.
        Thread({
            var second = 0
            while (true) {
                try { Thread.sleep(1000L) } catch (_: InterruptedException) { return@Thread }
                val s = synchronized(lock) { session?.takeIf { it.generation == gen } } ?: return@Thread
                val audioMs = synchronized(lock) { s.stats.totalSamples * 1000 / SAMPLE_RATE }
                val sample = runCatching { samplePath(context.applicationContext, second++, audioMs) }
                    .getOrElse { JSONObject().put("wallSecond", second - 1).put("error", it.javaClass.simpleName) }
                synchronized(lock) { if (session === s) { s.pathSeconds.put(sample); latestPath = sample } }
            }
        }, "D21KwsDebugPath").apply { isDaemon = true; start() }
        // Safety net when no PCM flows (voice stopped, route waiting): stop by wall clock too.
        Thread({
            try { Thread.sleep(duration * 1000L + 3000L) } catch (_: InterruptedException) { return@Thread }
            synchronized(lock) { if (session?.generation != gen) return@Thread }
            stop("wall_clock_timeout")
        }, "D21KwsDebugTimer").apply { isDaemon = true; start() }
        val result = mapOf("state" to "recording", "seconds" to duration, "wav" to wav.absolutePath, "json" to json.absolutePath)
        android.util.Log.i(TAG, JSONObject(result).toString())
        return result
    }

    /** Worker thread: [pcm] is exactly the chunk the worker converts for KWS; [kwsFed] whether KWS actually consumed it. */
    fun onChunk(pcm: ByteArray, kwsFed: Boolean) {
        if (!active) return
        var full = false
        synchronized(lock) {
            val s = session ?: return
            val take = minOf(pcm.size, s.maxBytes - s.pcm.size())
            if (take > 0) {
                s.pcm.write(pcm, 0, take); s.stats.feed(pcm, take, kwsFed, source)
                latestPath?.let { s.stats.current.path = it }
            }
            full = s.pcm.size() >= s.maxBytes
        }
        if (full) stop("max_duration")
    }

    /** Worker thread, after every KWS decode. sherpa reports a keyword only on a hit. */
    fun onKwsDecode(keyword: String, tokens: Array<String>?) {
        if (!active) return
        synchronized(lock) {
            val s = session ?: return
            val second = s.stats.current
            second.kwsDecodes++
            if (keyword.isNotEmpty()) {
                second.hits.add(keyword)
                s.events.put(JSONObject().apply {
                    put("type", "kws_hit"); put("keyword", keyword)
                    put("tokens", JSONArray((tokens ?: emptyArray()).toList()))
                    put("audioMs", s.stats.totalSamples * 1000 / SAMPLE_RATE)
                })
            }
        }
    }

    /** Wake/utterance/final events, so the sidecar shows what ASR made of the audio. */
    fun onVoiceEvent(type: String, fields: Map<String, Any>) {
        if (!active) return
        synchronized(lock) {
            val s = session ?: return
            s.events.put(JSONObject().apply {
                put("type", type)
                for (key in listOf("utteranceId", "keyword", "wakeKind", "text", "error", "reason")) fields[key]?.let { put(key, it.toString()) }
                put("audioMs", s.stats.totalSamples * 1000 / SAMPLE_RATE)
            })
        }
    }

    fun stop(reason: String = "requested"): Map<String, Any> {
        val s: Session
        val context: Context?
        synchronized(lock) {
            s = session ?: return mapOf("state" to "idle")
            session = null; active = false
            context = appContext
        }
        unregisterSco(context)
        val endSource = source
        val endVoice = runCatching { D21VoiceCapture.snapshot() }.getOrDefault(emptyMap())
        val endAudio = context?.let { runCatching { audioInfo(it) }.getOrNull() } ?: emptyMap()
        val bytes = s.pcm.size()
        val result = mapOf("state" to "stopped", "reason" to reason, "audioMs" to bytes * 1000L / (SAMPLE_RATE * 2),
            "wav" to s.wav.absolutePath, "json" to s.json.absolutePath)
        Thread({
            try {
                writeAtomically(s.wav) { out -> out.write(wavHeader(bytes)); s.pcm.writeTo(out) }
                val sidecar = JSONObject(s.meta.toString()).apply {
                    put("stopReason", reason)
                    put("stoppedAtMs", System.currentTimeMillis())
                    put("audioMs", bytes * 1000L / (SAMPLE_RATE * 2))
                    put("wallMs", System.currentTimeMillis() - s.startedWallMs)
                    put("audioRecordSampleRateAtEnd", endSource?.sampleRate ?: "unknown")
                    put("routeAtEnd", endSource?.route ?: "unknown")
                    put("audioAtEnd", JSONObject(endAudio))
                    put("voiceAtEnd", JSONObject(endVoice))
                    put("seconds", JSONArray(s.stats.all().map { secondJson(it) }))
                    put("pathSeconds", s.pathSeconds)
                    put("events", s.events)
                }
                writeAtomically(s.json) { it.write(sidecar.toString(2).toByteArray(Charsets.UTF_8)) }
                File(s.wav.parentFile, "latest.txt").writeText(s.wav.nameWithoutExtension + "\n")
                android.util.Log.i(TAG, JSONObject(result + mapOf("written" to true)).toString())
            } catch (error: Throwable) {
                android.util.Log.w(TAG, "write failed: ${error.message}")
            }
        }, "D21KwsDebugWrite").apply { isDaemon = true; start() }
        android.util.Log.i(TAG, JSONObject(result).toString())
        return result
    }

    fun snapshot(): Map<String, Any> = mapOf("kwsDebugCapture" to active)

    private fun writeAtomically(target: File, body: (java.io.OutputStream) -> Unit) {
        val temp = File(target.parentFile, "${target.name}.part")
        temp.outputStream().buffered().use(body)
        check(temp.renameTo(target)) { "DEBUG_CAPTURE_RENAME_FAILED" }
    }

    /** Parses "key=value" from AudioManager.getParameters; blank or missing is "unknown". */
    fun parameterValue(raw: String?, key: String): String {
        val entry = raw?.split(';')?.map { it.trim() }?.firstOrNull { it.startsWith("$key=") } ?: return "unknown"
        return entry.substringAfter('=').trim().ifEmpty { "unknown" }
    }

    /** "true"/"false" only when the HAL actually says so; otherwise "unknown". */
    fun scoWideband(btWbs: String, btSampleRate: String, scoInputRates: List<Int>): String = when {
        btWbs.equals("on", true) || btWbs.equals("true", true) -> "true"
        btWbs.equals("off", true) || btWbs.equals("false", true) -> "false"
        btSampleRate == "16000" -> "true"
        btSampleRate == "8000" -> "false"
        scoInputRates.isNotEmpty() && scoInputRates.all { it == 8000 } -> "false"
        else -> "unknown"
    }

    @Suppress("DEPRECATION")
    fun audioInfo(context: Context): Map<String, Any> {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        fun param(key: String) = parameterValue(runCatching { audio.getParameters(key) }.getOrNull(), key)
        val btWbs = param("bt_wbs")
        val btSampleRate = param("bt_samplerate")
        val scoInputs = runCatching { audio.getDevices(AudioManager.GET_DEVICES_INPUTS).filter { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO } }
            .getOrDefault(emptyList())
        val rates = scoInputs.flatMap { it.sampleRates.toList() }.distinct().sorted()
        val info = linkedMapOf<String, Any>(
            "btWbs" to btWbs, "btSampleRate" to btSampleRate,
            "scoInputDevices" to scoInputs.size,
            // Empty means the device accepts any rate (Android's convention), which tells nothing about the link.
            "scoInputSampleRates" to if (scoInputs.isEmpty() || rates.isEmpty()) "unknown" else rates.joinToString(","),
            "scoWideband" to scoWideband(btWbs, btSampleRate, rates),
            "audioMode" to audio.mode, "bluetoothScoOn" to audio.isBluetoothScoOn,
            "headsetWbsApi" to "unknown", // BluetoothHeadset exposes no public codec/WBS state.
        )
        if (Build.VERSION.SDK_INT >= 31) {
            val device = runCatching { audio.communicationDevice }.getOrNull()
            info["communicationDeviceType"] = device?.type ?: -1
            info["communicationDeviceName"] = device?.productName?.toString() ?: ""
        }
        return info
    }
}
