package local.aios.glass.meta

import android.content.Context
import android.media.*
import android.os.Bundle
import android.os.SystemClock
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import java.io.File
import java.util.concurrent.atomic.AtomicLong

/** One bounded encoder/publication worker for the selected DAT camera owner. */
internal class MetaMediaSession(
    private val context: Context, val owner: String, val id: String,
    val options: MediaOptions, private val deviceId: String,
    private val emit: (Map<String, Any?>) -> Unit
) {
    private data class Raw(val bytes: ByteArray, val width: Int, val height: Int, val timeUs: Long)
    private data class Pcm(val bytes: ByteArray, val timeUs: Long)
    private val frames = Channel<Raw>(2, BufferOverflow.DROP_OLDEST, onUndeliveredElement = { dropped.incrementAndGet() })
    private val audio = Channel<Pcm>(100)
    private val dropped = AtomicLong()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private val ready = CompletableDeferred<Unit>()
    val done = CompletableDeferred<Map<String, Any?>>()
    private val file = File(context.filesDir, "aios-meta-capture/$id.mp4")
    @Volatile private var stopped = false
    @Volatile private var discard = false
    @Volatile private var heartbeat = SystemClock.elapsedRealtime()
    @Volatile private var sink: EncodedMediaSink? = null
    @Volatile private var whip: WhipPublisher? = null
    @Volatile private var failure: String? = null
    @Volatile private var state: Map<String, Any?> = mapOf("state" to "starting")
    private var frameCount = 0L
    private var audioBytes = 0L
    @Volatile private var originUs = 0L
    private var lastPtsUs = -1L
    private var lastAudioUs = 0L
    private var lastVideoUs = 0L
    private var encodedBytes = 0L
    private var retries = 0
    private var previousWhipBytes = 0L
    private var videoCodec: MediaCodec? = null
    private var audioCodec: MediaCodec? = null
    private var videoFormat = false
    private var audioFormat = false

    fun snapshot() = state
    fun hasSourceFrame() = originUs != 0L
    fun keepalive() { heartbeat = SystemClock.elapsedRealtime() }
    fun video(bytes: ByteArray, width: Int, height: Int, timestampUs: Long) {
        // DAT may briefly report dimensions that disagree with its buffer. As in
        // the photo path, discard these frames without ending a healthy capture.
        // They must not advance lastVideoUs: sustained bad input still times out.
        if (!I420FrameConverter.isValid(bytes, width, height)) {
            val count = dropped.incrementAndGet()
            if (count <= 3 || count % 100 == 0L) android.util.Log.w("AIOS:Meta", "invalid_i420 width=$width height=$height bytes=${bytes.size}")
            return
        }
        if (!stopped) frames.trySend(Raw(bytes, width, height, timestampUs))
    }
    fun pcm(bytes: ByteArray, timestampUs: Long) {
        if (!options.audio || stopped || originUs == 0L) return
        if (bytes.size > 8192 || bytes.size % 2 != 0) { failure = "INVALID_PCM"; return }
        if (!audio.trySend(Pcm(bytes, timestampUs)).isSuccess) failure = "AUDIO_BACKPRESSURE"
    }
    private fun publish(status: String, error: String? = null) {
        state = mapOf("owner" to owner, "id" to id, "kind" to options.kind, "state" to status,
            "frames" to frameCount, "audioBytes" to audioBytes, "bytes" to encodedBytes,
            "droppedFrames" to dropped.get(), "durationMs" to (if (originUs == 0L) 0 else (SystemClock.elapsedRealtimeNanos() / 1000 - originUs) / 1000),
            "reconnects" to (sink?.reconnects ?: retries), "error" to error)
        context.getSharedPreferences("aios_media_session", Context.MODE_PRIVATE).edit()
            .putString("snapshot", org.json.JSONObject(state).toString()).apply()
        emit(state)
    }
    suspend fun start() {
        publish("starting")
        job = scope.launch { run() }
        withTimeout(25_000) { ready.await() }
    }
    suspend fun stop(cancel: Boolean): Map<String, Any?> {
        discard = discard || cancel
        stopped = true
        if (cancel || options.kind == "stream" || !ready.isCompleted) withContext(Dispatchers.IO) { sink?.interruptNetwork(); whip?.interrupt() }
        return withTimeout(20_000) { done.await() }
    }

    private suspend fun run() {
        var failureCause: Throwable? = null
        try {
            val webRtc = options.kind == "stream" && options.destination?.startsWith("http") == true
            if (webRtc) { whip = WhipPublisher(context, options); whip!!.open() }
            else { sink = EncodedMediaSink(options, file) { publish("reconnecting", it) }; sink!!.open() }
            var lastReport = 0L
            val startedAt = SystemClock.elapsedRealtime()
            while (!stopped && currentCoroutineContext().isActive) {
                failure?.let { error(it) }
                val now = SystemClock.elapsedRealtime()
                check(now - heartbeat < 30_000) { "MEDIA_KEEPALIVE_TIMEOUT" }
                val raw = withTimeoutOrNull(20) { frames.receive() }
                if (raw != null) {
                    if (originUs == 0L) { originUs = raw.timeUs; lastAudioUs = originUs }
                    lastVideoUs = raw.timeUs
                    if (raw.timeUs - originUs - lastPtsUs >= 1_000_000 / options.fps || lastPtsUs < 0) {
                        if (webRtc) {
                            whip!!.failure?.let {
                                if (++retries > 3) error("STREAM_RECONNECT_EXHAUSTED")
                                publish("reconnecting", it)
                                previousWhipBytes += whip!!.bytesSent
                                whip!!.close(); whip = WhipPublisher(context, options); whip!!.open()
                            }
                            whip!!.video(raw.bytes, raw.width, raw.height, raw.timeUs * 1000)
                            frameCount++
                            if (whip!!.connected && (!options.audio || audioBytes > 0)) ready.complete(Unit)
                        } else {
                            val normalized = if (raw.width == options.width && raw.height == options.height) raw else {
                                val bytes = I420FrameConverter.resize(raw.bytes, raw.width, raw.height, options.width, options.height)
                                    ?: error("VIDEO_FORMAT_CHANGED: ${raw.width}x${raw.height}, expected ${options.width}x${options.height}")
                                Raw(bytes, options.width, options.height, raw.timeUs)
                            }
                            if (videoCodec == null) createCodecs()
                            encodeVideo(normalized)
                        }
                        lastPtsUs = raw.timeUs - originUs
                    }
                }
                repeat(16) {
                    val chunk = audio.tryReceive().getOrNull() ?: return@repeat
                    if (originUs == 0L) return@repeat
                    lastAudioUs = chunk.timeUs
                    if (webRtc) { whip!!.audio(chunk.bytes); audioBytes += chunk.bytes.size }
                    else encodeAudio(chunk)
                }
                if (!webRtc) { drain(false); if (options.audio) drain(true) }
                val elapsed = if (originUs == 0L) now - startedAt else now - originUs / 1000
                check(elapsed < 20_000 || ready.isCompleted) { "MEDIA_START_TIMEOUT" }
                if (originUs != 0L) {
                    check(now - lastVideoUs / 1000 < 10_000) { "VIDEO_SOURCE_TIMEOUT" }
                    if (options.audio) check(now - lastAudioUs / 1000 < 8_000) { "AUDIO_SOURCE_TIMEOUT" }
                    if (elapsed >= options.maxDurationMs) { stopped = true }
                }
                if (sink?.sizeLimited == true) stopped = true
                encodedBytes = sink?.bytes ?: (previousWhipBytes + (whip?.bytesSent ?: 0L))
                check(encodedBytes < options.maxBytes) { "MEDIA_SIZE_LIMIT" }
                if (now - lastReport >= 1000) { publish(if (ready.isCompleted) if (options.kind == "stream") "streaming" else "recording" else "starting"); lastReport = now }
            }
            if (!discard && options.kind == "recording" && sink != null && frameCount > 0) {
                signalEnd(videoCodec); signalEnd(audioCodec)
                val deadline = SystemClock.elapsedRealtime() + 2000
                while (SystemClock.elapsedRealtime() < deadline && (!videoEos || (options.audio && !audioEos))) {
                    drain(false); if (options.audio) drain(true); delay(5)
                }
            }
            if (!discard) check(frameCount > 0 && ready.isCompleted) { "NO_VIDEO_RECORDED" }
        } catch (e: Throwable) {
            if (!(stopped && (discard || options.kind == "stream"))) { failureCause = e; discard = true }
        }
        finally {
            stopped = true
            for (codec in listOf(videoCodec, audioCodec)) { runCatching { codec?.stop() }; runCatching { codec?.release() } }
            videoCodec = null; audioCodec = null
            try { sink?.close() } catch (e: Throwable) { if (failureCause == null) failureCause = e; discard = true }
            try { whip?.close() } catch (e: Throwable) { if (failureCause == null) failureCause = e; discard = true }
            frames.cancel(); audio.cancel()
            if (discard) file.delete()
            val finalError = failureCause
            if (finalError != null) {
                if (!ready.isCompleted) ready.completeExceptionally(finalError)
                publish("failed", finalError.message ?: "MEDIA_FAILED")
                done.completeExceptionally(finalError)
            } else {
                if (!ready.isCompleted) ready.completeExceptionally(CancellationException("MEDIA_CANCELLED"))
                publish(if (discard) "cancelled" else "stopped")
                done.complete(state + mapOf("uri" to if (discard || options.kind != "recording") null else android.net.Uri.fromFile(file).toString(),
                    "bytes" to if (options.kind == "recording" && !discard) file.length() else encodedBytes,
                    "mime_type" to "video/mp4", "width" to options.width, "height" to options.height,
                    "source" to "video_recording", "device_id" to deviceId, "sdk_version" to "1.0.0",
                    "elapsed_ms" to (state["durationMs"] ?: 0), "frame_age_ms" to 0))
            }
            scope.cancel()
        }
    }

    private fun createCodecs() {
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, options.width, options.height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
            setInteger(MediaFormat.KEY_BIT_RATE, options.bitrate); setInteger(MediaFormat.KEY_FRAME_RATE, options.fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        }
        videoCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC).also {
            it.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE); it.start()
        }
        if (options.audio) audioCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC).also {
            val audio = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, 16000, 1).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 64000); setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 8192)
            }
            it.configure(audio, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE); it.start()
        }
    }
    private fun encodeVideo(raw: Raw) {
        val codec = checkNotNull(videoCodec)
        val index = codec.dequeueInputBuffer(0)
        if (index < 0) { dropped.incrementAndGet(); return }
        val image = codec.getInputImage(index) ?: error("ENCODER_YUV_INPUT_UNAVAILABLE")
        try {
            var offset = 0
            for (p in 0..2) {
                val width = if (p == 0) raw.width else raw.width / 2
                val height = if (p == 0) raw.height else raw.height / 2
                val plane = image.planes[p]; val buffer = plane.buffer
                for (row in 0 until height) {
                    if (plane.pixelStride == 1) { buffer.position(row * plane.rowStride); buffer.put(raw.bytes, offset + row * width, width) }
                    else for (col in 0 until width) buffer.put(row * plane.rowStride + col * plane.pixelStride, raw.bytes[offset + row * width + col])
                }
                offset += width * height
            }
        } finally { image.close() }
        codec.queueInputBuffer(index, 0, raw.bytes.size, raw.timeUs - originUs, 0)
    }
    private var audioPts = -1L
    private fun encodeAudio(chunk: Pcm) {
        val codec = audioCodec ?: return
        val index = codec.dequeueInputBuffer(5000)
        check(index >= 0) { "AUDIO_ENCODER_BACKPRESSURE" }
        codec.getInputBuffer(index)!!.apply { clear(); put(chunk.bytes) }
        val pts = maxOf(audioPts + 1, chunk.timeUs - originUs - chunk.bytes.size * 1_000_000L / 32000, 0)
        codec.queueInputBuffer(index, 0, chunk.bytes.size, pts, 0); audioPts = pts; audioBytes += chunk.bytes.size
    }
    private var videoEos = false
    private var audioEos = false
    private fun signalEnd(codec: MediaCodec?) {
        if (codec == null) return
        val input = codec.dequeueInputBuffer(10000)
        if (input >= 0) codec.queueInputBuffer(input, 0, 0, SystemClock.elapsedRealtimeNanos() / 1000 - originUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
    }
    private suspend fun drain(isAudio: Boolean) {
        val codec = (if (isAudio) audioCodec else videoCodec) ?: return
        val info = MediaCodec.BufferInfo()
        repeat(32) {
            val index = codec.dequeueOutputBuffer(info, 0)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                sink!!.format(isAudio, codec.outputFormat)
                if (isAudio) audioFormat = true else videoFormat = true
                if (videoFormat && (!options.audio || audioFormat)) videoCodec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
            } else if (index >= 0) {
                try {
                    if (sink!!.write(isAudio, checkNotNull(codec.getOutputBuffer(index)), info) && !isAudio) {
                        frameCount++
                        if (!options.audio || audioBytes > 0) ready.complete(Unit)
                    }
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) { if (isAudio) audioEos = true else videoEos = true }
                } finally { codec.releaseOutputBuffer(index, false) }
            } else return
        }
    }
}
