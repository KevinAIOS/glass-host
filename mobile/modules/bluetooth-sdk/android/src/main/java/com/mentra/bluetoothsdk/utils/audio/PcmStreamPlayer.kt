package com.mentra.bluetoothsdk.utils.audio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Base64
import android.util.Log
import java.util.ArrayDeque
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.max
import local.aios.glass.audio.SelectedBluetoothAudio

/**
 * Live PCM chunk player for miniapp `speaker.createStream()`.
 *
 * One instance = one stream session. 16-bit LE PCM only. Unlike the SCO-tuned
 * [PCMAudioPlayer], this uses USAGE_MEDIA so the OS routes it like any media
 * playback (A2DP to connected glasses, else phone speaker).
 *
 * Threading: a dedicated feeder thread drains an in-memory chunk queue into a
 * MODE_STREAM AudioTrack (AudioTrack.write blocks there, not on callers).
 * `write` blocks the CALLING thread only while the backlog exceeds
 * [BACKPRESSURE_CEILING_MS] — call it from a background dispatcher. When the
 * track underruns (queue empty), AudioTrack plays silence and playback resumes
 * seamlessly on the next chunk; no stop/start pops.
 */
class PcmStreamPlayer @JvmOverloads constructor(
        private val streamId: String,
        private val sampleRate: Int,
        channels: Int,
        volume: Float,
        requireSelectedOutput: Boolean = false,
        private val lowLatencyBufferMs: Int = 0,
        private val onTiming: ((String, Map<String, Any>) -> Unit)? = null,
) {
    // Preserve the existing five-argument callback constructor for compiled SDK clients.
    constructor(streamId: String, sampleRate: Int, channels: Int, volume: Float,
        onTiming: ((String, Map<String, Any>) -> Unit)?) : this(streamId, sampleRate, channels, volume, false, 0, onTiming)
    // Preserve the full previously published strict-route JVM constructor as well.
    constructor(streamId: String, sampleRate: Int, channels: Int, volume: Float, requireSelectedOutput: Boolean,
        onTiming: ((String, Map<String, Any>) -> Unit)?) : this(streamId, sampleRate, channels, volume, requireSelectedOutput, 0, onTiming)
    companion object {
        private const val TAG = "PcmStreamPlayer"

        /** write() blocks while more than this is queued but unplayed. */
        private const val BACKPRESSURE_CEILING_MS = 2_000L

        /** Hard cap — writes that would exceed this are rejected outright. */
        private const val MAX_BACKLOG_MS = 10_000L

        /** AudioTrack buffer: max(4x minimum, 500ms) of jitter headroom. */
        private const val TRACK_BUFFER_MS = 500
    }

    private val bytesPerFrame = 2 * channels
    private val channelMask =
            if (channels >= 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO

    private val lock = ReentrantLock()
    private val queueChanged = lock.newCondition()

    /** Pending chunks not yet handed to AudioTrack. Guarded by [lock]. */
    private val queue = ArrayDeque<ByteArray>()
    private var queuedBytes = 0L

    /** Total frames handed to AudioTrack.write. Guarded by [lock]. */
    private var framesWritten = 0L

    private var closing = false
    private var aborted = false
    private var writeInProgress = false
    private var released = false
    private var finalPlayedFrames: Long? = null
    private var endedError: String? = null

    private lateinit var audioTrack: AudioTrack
    private lateinit var feeder: Thread
    // Capture and validate the same route. A caller's earlier check can race with disconnect.
    private val selectedOutput = SelectedBluetoothAudio.output().also {
        check(!requireSelectedOutput || it != null) { "GLASSES_SPEAKER_REQUIRED" }
    }
    // Opt-in only: generic miniapp construction and buffering remain unchanged.
    private val lowLatencyPlayer = if (lowLatencyBufferMs > 0) LowLatencyPcmStream(
        streamId, sampleRate, channels, volume, selectedOutput, lowLatencyBufferMs, onTiming) else null
    @Volatile private var outputRouteVerifiedMonotonicMs = 0L
    @Volatile private var firstAudioWriteStartedMonotonicMs = 0L
    @Volatile private var firstAudioWriteCompletedMonotonicMs = 0L
    @Volatile private var abortRequestedMonotonicMs = 0L
    @Volatile private var abortCompletedMonotonicMs = 0L
    @Volatile private var abortFlushSucceeded = false
    @Volatile private var releaseSucceeded = false
    @Volatile private var verifiedOutput: Map<String, Any> = emptyMap()

    fun timingSnapshot(): Map<String, Any> = lowLatencyPlayer?.timingSnapshot() ?: mapOf(
        "outputRouteVerifiedMonotonicMs" to outputRouteVerifiedMonotonicMs,
        "firstAudioWriteStartedMonotonicMs" to firstAudioWriteStartedMonotonicMs,
        "firstAudioWriteCompletedMonotonicMs" to firstAudioWriteCompletedMonotonicMs,
        "abortRequestedMonotonicMs" to abortRequestedMonotonicMs,
        "abortCompletedMonotonicMs" to abortCompletedMonotonicMs,
        "abortFlushSucceeded" to abortFlushSucceeded, "releaseSucceeded" to releaseSucceeded,
        "verifiedOutput" to verifiedOutput)

    private fun timing(event: String) { runCatching { onTiming?.invoke(event, timingSnapshot()) } }

    init {
        if (lowLatencyPlayer == null) {
        val minBuf =
                AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
        val jitterBuf = sampleRate * bytesPerFrame * TRACK_BUFFER_MS / 1000
        audioTrack =
                AudioTrack.Builder()
                        .setAudioAttributes(
                                AudioAttributes.Builder()
                                        .setUsage(if (selectedOutput?.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
                                            AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA)
                                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                        .build()
                        )
                        .setAudioFormat(
                                AudioFormat.Builder()
                                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                        .setSampleRate(sampleRate)
                                        .setChannelMask(channelMask)
                                        .build()
                        )
                        .setBufferSizeInBytes(max(minBuf * 4, jitterBuf))
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build()
        if (audioTrack.state != AudioTrack.STATE_INITIALIZED) {
            audioTrack.release()
            throw IllegalStateException("AudioTrack failed to initialize (rate=$sampleRate)")
        }
        if (selectedOutput != null && !audioTrack.setPreferredDevice(selectedOutput)) {
            audioTrack.release()
            error("BLUETOOTH_OUTPUT_ROUTE_REJECTED")
        }
        audioTrack.setVolume(volume.coerceIn(0f, 1f))
        audioTrack.play()

        feeder =
                Thread({ feedLoop() }, "PcmStreamPlayer-$streamId").apply {
                    isDaemon = true
                    start()
                }
        Log.d(TAG, "[$streamId] opened: rate=$sampleRate ch=$channels vol=$volume")
        }
    }

    /** Milliseconds of audio accepted but not yet played out. */
    private fun backlogMsLocked(): Long {
        val playedFrames = audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL
        val queuedFrames = queuedBytes / bytesPerFrame
        return max(0L, (framesWritten - playedFrames + queuedFrames)) * 1000L / sampleRate
    }

    /**
     * Append base64-encoded 16-bit LE PCM. Blocks while the backlog is above
     * the backpressure ceiling. Returns the backlog in ms after this chunk.
     */
    fun write(base64: String): Long = write(Base64.decode(base64, Base64.DEFAULT))

    /** Native PCM ownership transfers to the queue; callers must not mutate it after writing. */
    fun write(bytes: ByteArray): Long {
        lowLatencyPlayer?.let { return it.write(bytes) }
        require(bytes.isNotEmpty()) { "PCM chunk is empty" }
        require(bytes.size % bytesPerFrame == 0) {
            "PCM chunk length ${bytes.size} is not aligned to a $bytesPerFrame-byte frame"
        }
        lock.withLock {
            check(!closing && !aborted) { "stream is closed" }
            endedError?.let { throw IllegalStateException(it) }
            check(backlogMsLocked() + bytes.size / bytesPerFrame * 1000L / sampleRate <= MAX_BACKLOG_MS) {
                "backlog exceeds ${MAX_BACKLOG_MS}ms — producer is not throttling"
            }
            queue.add(bytes)
            queuedBytes += bytes.size
            queueChanged.signalAll()
            // Backpressure: hold the caller until the feeder drains below the
            // ceiling. Caller is a background dispatcher, never the UI thread.
            while (backlogMsLocked() > BACKPRESSURE_CEILING_MS && !closing && !aborted && endedError == null) {
                queueChanged.await()
            }
            endedError?.let { throw IllegalStateException(it) }
            check(!closing && !aborted) { "stream is closed" }
            return backlogMsLocked()
        }
    }

    /**
     * Drain everything queued, then stop. Blocks until played out. Returns the
     * total played duration in ms.
     */
    fun close(): Long {
        lowLatencyPlayer?.let { return it.close() }
        lock.withLock {
            if (aborted) return playedMsLocked()
            closing = true
            queueChanged.signalAll()
            // Wait for the feeder to hand everything to the track...
            while ((queue.isNotEmpty() || writeInProgress) && endedError == null && !aborted) {
                queueChanged.await()
            }
        }
        // ...then for the track to play it out while AudioTrack is still in
        // PLAYSTATE_PLAYING. Calling stop() first flushes pending MODE_STREAM
        // audio on several Android builds and truncates the final chunk.
        try {
            val deadline = System.currentTimeMillis() + MAX_BACKLOG_MS
            while (System.currentTimeMillis() < deadline) {
                val drained =
                        lock.withLock {
                            val played = audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL
                            played >= framesWritten || endedError != null
                        }
                if (drained) break
                Thread.sleep(20)
            }
            // Android resets playbackHeadPosition on stop/flush. Preserve the
            // actual played duration while the track is still running.
            lock.withLock { finalPlayedFrames = audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL }
            audioTrack.stop()
        } catch (e: Exception) {
            Log.w(TAG, "[$streamId] drain-on-close failed", e)
        } finally {
            releaseInternals()
        }
        lock.withLock { endedError?.let { throw IllegalStateException(it) } }
        return playedMsLocked()
    }

    /** Stop now, dropping the backlog. Idempotent. */
    fun abort() {
        lowLatencyPlayer?.let { it.abort(); return }
        lock.withLock {
            if (aborted) return
            abortRequestedMonotonicMs = android.os.SystemClock.elapsedRealtime()
            finalPlayedFrames = audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL
            aborted = true
            queue.clear()
            queuedBytes = 0
            queueChanged.signalAll()
        }
        try {
            audioTrack.pause()
            audioTrack.flush()
            abortFlushSucceeded = true
        } catch (e: Exception) {
            Log.w(TAG, "[$streamId] abort flush failed", e)
        }
        releaseInternals()
        abortCompletedMonotonicMs = android.os.SystemClock.elapsedRealtime()
        timing("player_abort_completed")
        Log.d(TAG, "[$streamId] aborted")
    }

    /** Played duration so far, in ms. */
    fun playedMs(): Long = lowLatencyPlayer?.playedMs() ?: lock.withLock { playedMsLocked() }

    /** Optional readiness wait; D21 deliberately overlaps preparation with its HTTP request. */
    fun awaitReady(timeoutMs: Long = 5_000) { lowLatencyPlayer?.awaitReady(timeoutMs) }

    /** Optional diagnostics only; legacy buffered playback has no segment-head observer. */
    fun markDiagnosticSegment(fields: Map<String, Any>) { lowLatencyPlayer?.markDiagnosticSegment(fields) }

    private fun playedMsLocked(): Long {
        val played =
                finalPlayedFrames
                        ?: try {
                            audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL
                        } catch (e: Exception) {
                            framesWritten
                        }
        return played * 1000L / sampleRate
    }

    private fun feedLoop() {
        try {
            selectedOutput?.let { expected ->
                // Activate with silence; no user audio is submitted before the actual route is verified.
                val silence = ByteArray(sampleRate * bytesPerFrame / 50)
                val deadline = android.os.SystemClock.elapsedRealtime() + 3000
                var actual = audioTrack.routedDevice
                while (!SelectedBluetoothAudio.acceptsOutput(actual, expected)) {
                    if (lock.withLock { aborted }) return
                    check(android.os.SystemClock.elapsedRealtime() < deadline) { "BLUETOOTH_OUTPUT_ROUTE_TIMEOUT" }
                    val n = audioTrack.write(silence, 0, silence.size)
                    check(n > 0) { "BLUETOOTH_OUTPUT_START_FAILED" }
                    lock.withLock { framesWritten += n / bytesPerFrame }
                    Thread.sleep(20)
                    actual = audioTrack.routedDevice
                }
                outputRouteVerifiedMonotonicMs = android.os.SystemClock.elapsedRealtime()
                SelectedBluetoothAudio.recordOutput(expected)
                actual?.let { verified ->
                    verifiedOutput = mapOf("name" to verified.productName.toString(), "address" to verified.address, "type" to verified.type)
                }
                timing("output_route_verified")
            }
            while (true) {
                val chunk: ByteArray =
                        lock.withLock {
                            while (queue.isEmpty() && !closing && !aborted) {
                                queueChanged.await()
                            }
                            if (aborted) return
                            if (queue.isEmpty() && closing) return
                            queue.poll()!!.also { writeInProgress = true }
                        }
                // Blocking write OUTSIDE the lock so write()/abort() stay responsive.
                var off = 0
                while (off < chunk.size) {
                    if (lock.withLock { aborted }) return
                    selectedOutput?.let { check(SelectedBluetoothAudio.acceptsOutput(audioTrack.routedDevice, it)) { "BLUETOOTH_OUTPUT_ROUTE_LOST" } }
                    val writeStarted = android.os.SystemClock.elapsedRealtime()
                    val n = audioTrack.write(chunk, off, chunk.size - off)
                    if (n <= 0) throw IllegalStateException("AudioTrack.write error $n")
                    if (firstAudioWriteStartedMonotonicMs == 0L) {
                        firstAudioWriteStartedMonotonicMs = writeStarted
                        firstAudioWriteCompletedMonotonicMs = android.os.SystemClock.elapsedRealtime()
                        timing("first_audio_write")
                    }
                    off += n
                }
                lock.withLock {
                    queuedBytes -= chunk.size
                    framesWritten += chunk.size / bytesPerFrame
                    writeInProgress = false
                    queueChanged.signalAll()
                }
            }
        } catch (e: Exception) {
            if (selectedOutput != null) runCatching { audioTrack.pause(); audioTrack.flush() }
            if (!aborted) {
                Log.e(TAG, "[$streamId] feeder failed", e)
                lock.withLock {
                    endedError = e.message ?: "feeder failed"
                    queue.clear()
                    queuedBytes = 0
                    writeInProgress = false
                    queueChanged.signalAll()
                }
            }
        } finally {
            lock.withLock { queueChanged.signalAll() }
        }
    }

    private fun releaseInternals() {
        val shouldRelease =
                lock.withLock {
                    if (released) {
                        false
                    } else {
                        finalPlayedFrames = finalPlayedFrames ?:
                                try {
                                    audioTrack.playbackHeadPosition.toLong() and 0xFFFFFFFFL
                                } catch (_: Exception) {
                                    framesWritten
                                }
                        released = true
                        true
                    }
                }
        if (!shouldRelease) return
        try {
            audioTrack.release()
            releaseSucceeded = true
        } catch (e: Exception) {
            Log.w(TAG, "[$streamId] release failed", e)
        }
    }
}

/** D21 opt-in stream. Preparation runs alongside HTTP; cancellation owns the track before play. */
private class LowLatencyPcmStream(
    streamId: String,
    private val sampleRate: Int,
    channels: Int,
    private val volume: Float,
    private val selectedOutput: android.media.AudioDeviceInfo?,
    private val bufferMs: Int,
    private val onTiming: ((String, Map<String, Any>) -> Unit)?,
) {
    private val bytesPerFrame = channels * 2
    private val channelMask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
    private val lock = ReentrantLock()
    private val changed = lock.newCondition()
    private val io = Any()
    private val queue = ArrayDeque<ByteArray>()
    @Volatile private var track: AudioTrack? = null
    @Volatile private var aborted = false
    private var closing = false
    private var ready = false
    private var done = false
    private var failure: Exception? = null
    private var queuedBytes = 0L
    private var writtenFrames = 0L
    private var routeFrames = 0L
    private var finalHead = 0L
    private var drained = false
    private val metrics = java.util.concurrent.ConcurrentHashMap<String, Any>()
    private var firstContent = true
    private var firstBufferChecked = false
    private var lastBuffer = -1
    private var headObserved = false
    private val diagnosticSegments = PcmSegmentTimings()
    private var diagnosticHandlerThread: android.os.HandlerThread? = null
    private var diagnosticMarkerOwned = false
    private var diagnosticMarkerUnavailable = false
    private var underrunsBeforeContent = 0
    private val worker = Thread({ feed() }, "PcmStreamPlayer-$streamId").apply { isDaemon = true }

    init {
        require(bufferMs in 20..500) { "SPEECH_TRACK_BUFFER_INVALID" }
        worker.start()
    }
    private fun now() = android.os.SystemClock.elapsedRealtime()
    fun timingSnapshot(): Map<String, Any> = metrics.toMap()
    private fun timing(name: String, fields: Map<String, Any> = emptyMap()) {
        metrics.putAll(fields)
        runCatching { onTiming?.invoke(name, timingSnapshot()) }
    }
    private fun current(audio: AudioTrack? = null) {
        check(!aborted && !Thread.currentThread().isInterrupted() && (audio == null || track === audio)) { "SPEECH_CANCELLED" }
    }
    private fun checkRoute(audio: AudioTrack) {
        current(audio)
        selectedOutput?.let {
            check(SelectedBluetoothAudio.acceptsOutput(audio.routedDevice, it)) { "BLUETOOTH_OUTPUT_ROUTE_LOST" }
        }
    }
    private fun head(audio: AudioTrack): Long = audio.playbackHeadPosition.toLong() and 0xffffffffL
    private fun observeHead(audio: AudioTrack, basis: String = "poll_on_existing_player_work"): Long {
        val value = head(audio)
        if (!firstContent && !headObserved && value > routeFrames) {
            headObserved = true
            timing("first_content_head_advanced", mapOf("firstContentHeadAdvancedMonotonicMs" to now(),
                "firstContentHeadFrames" to value, "latencyScope" to "software_playback_head_not_acoustic"))
        }
        val contentHead = lock.withLock { value - routeFrames }
        diagnosticSegments.observe(contentHead, now(), basis).forEach { fields ->
            // Do not retain segment identity in shared metrics: another segment owns later events.
            runCatching { onTiming?.invoke("segment_content_head_advanced", timingSnapshot() + fields) }
        }
        armDiagnosticMarker(audio)
        return value
    }
    fun markDiagnosticSegment(fields: Map<String, Any>) {
        lock.withLock {
            diagnosticSegments.mark(writtenFrames - routeFrames + queuedBytes / bytesPerFrame, fields)
        }
        track?.let(::armDiagnosticMarker)
    }
    /** AudioTrack callbacks improve observation timeliness; scheduling delay is still unknown. */
    private fun armDiagnosticMarker(audio: AudioTrack) {
        runCatching {
            synchronized(io) {
                if (track !== audio || aborted || diagnosticMarkerUnavailable) return
                val marker = lock.withLock {
                    if (!ready) null else diagnosticSegments.nextContentFrame()?.let { routeFrames + it + 1 }
                } ?: return
                if (marker !in 1..Int.MAX_VALUE.toLong()) return
                if (!diagnosticMarkerOwned) {
                    // This private track has no other listener in this source. Never replace an
                    // already configured marker/periodic observer, including future integrations.
                    if (audio.notificationMarkerPosition != 0 || audio.positionNotificationPeriod != 0) {
                        diagnosticMarkerUnavailable = true
                        return
                    }
                    val thread = android.os.HandlerThread("AIOS-playback-timing").also { it.start() }
                    diagnosticHandlerThread = thread
                    audio.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
                        override fun onMarkerReached(track: AudioTrack) {
                            if (this@LowLatencyPcmStream.track === track && !aborted)
                                runCatching { observeHead(track, "audiotrack_marker_callback") }
                        }
                        override fun onPeriodicNotification(track: AudioTrack) = Unit
                    }, android.os.Handler(thread.looper))
                    diagnosticMarkerOwned = true
                }
                if (audio.setNotificationMarkerPosition(marker.toInt()) != AudioTrack.SUCCESS)
                    diagnosticMarkerUnavailable = true
            }
        }.onFailure { diagnosticMarkerUnavailable = true }
    }
    private fun resize(audio: AudioTrack, phase: String) {
        checkRoute(audio)
        val requested = sampleRate * bufferMs / 1000
        val before = audio.bufferSizeInFrames
        val result = audio.setBufferSizeInFrames(requested)
        timing("track_buffer_resized", mapOf("bufferResizePhase" to phase, "requestedTrackBufferFrames" to requested,
            "bufferBeforeResizeFrames" to before, "bufferResizeResult" to result,
            "actualTrackBufferFrames" to audio.bufferSizeInFrames, "trackBufferCapacityFrames" to audio.bufferCapacityInFrames))
        check(result >= 0) { "SPEECH_TRACK_BUFFER_RESIZE_FAILED" }
    }
    private fun prepare(): AudioTrack {
        current()
        timing("player_prepare_started", mapOf("playerPrepareStartedMonotonicMs" to now(), "targetTrackBufferMs" to bufferMs))
        val minimum = AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "SPEECH_TRACK_MINIMUM_INVALID" }
        val requested = max(minimum * 4, sampleRate * bytesPerFrame / 2)
        val audio = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder()
                .setUsage(if (selectedOutput?.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
                    AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate).setChannelMask(channelMask)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setBufferSizeInBytes(requested).setTransferMode(AudioTrack.MODE_STREAM).build()
        synchronized(io) {
            if (aborted || Thread.currentThread().isInterrupted()) {
                audio.release()
                metrics["releaseSucceeded"] = true
                error("SPEECH_CANCELLED")
            }
            track = audio
            check(audio.state == AudioTrack.STATE_INITIALIZED) { "SPEECH_TRACK_INITIALIZE_FAILED" }
            selectedOutput?.let { check(audio.setPreferredDevice(it)) { "BLUETOOTH_OUTPUT_ROUTE_REJECTED" } }
            audio.setVolume(volume.coerceIn(0f, 1f))
            current(audio)
            audio.play()
        }
        timing("player_track_started", mapOf("minimumTrackBufferBytes" to minimum, "requestedTrackCapacityBytes" to requested,
            "actualTrackBufferFrames" to audio.bufferSizeInFrames, "trackBufferCapacityFrames" to audio.bufferCapacityInFrames))
        selectedOutput?.let { expected ->
            val silence = ByteArray(sampleRate * bytesPerFrame * 20 / 1000)
            val deadline = now() + 3_000
            while (!SelectedBluetoothAudio.acceptsOutput(audio.routedDevice, expected)) {
                current(audio)
                check(now() < deadline) { "BLUETOOTH_OUTPUT_ROUTE_TIMEOUT" }
                val count = synchronized(io) {
                    current(audio)
                    audio.write(silence, 0, silence.size, AudioTrack.WRITE_NON_BLOCKING)
                }
                check(count >= 0 && count % bytesPerFrame == 0) { "BLUETOOTH_OUTPUT_START_FAILED" }
                lock.withLock { writtenFrames += count / bytesPerFrame; routeFrames += count / bytesPerFrame }
                Thread.sleep(20)
            }
            checkRoute(audio)
            SelectedBluetoothAudio.recordOutput(expected)
            timing("output_route_verified", mapOf("outputRouteVerifiedMonotonicMs" to now(),
                "verifiedOutput" to mapOf("name" to expected.productName.toString(), "address" to expected.address, "type" to expected.type)))
        }
        synchronized(io) { resize(audio, "route") }
        lock.withLock { current(audio); ready = true; changed.signalAll() }
        timing("player_ready", mapOf("playerReadyMonotonicMs" to now()))
        armDiagnosticMarker(audio)
        return audio
    }
    fun awaitReady(timeoutMs: Long) {
        require(timeoutMs > 0)
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        lock.withLock {
            while (!ready && failure == null && !aborted && !done) {
                val remaining = deadline - System.nanoTime()
                check(remaining > 0) { "SPEECH_PLAYER_READY_TIMEOUT" }
                changed.awaitNanos(remaining)
            }
            failure?.let { throw it }; current(); check(ready) { "SPEECH_PLAYER_NOT_READY" }
        }
    }
    private fun backlogMs(): Long {
        val played = track?.let { runCatching { head(it) }.getOrDefault(finalHead) } ?: finalHead
        return max(0, writtenFrames + queuedBytes / bytesPerFrame - played) * 1000 / sampleRate
    }
    fun write(bytes: ByteArray): Long {
        require(bytes.isNotEmpty() && bytes.size % bytesPerFrame == 0) { "SPEECH_PCM_FRAME_INVALID" }
        lock.withLock {
            current(); failure?.let { throw it }; check(!closing && !done) { "SPEECH_STREAM_CLOSED" }
            check(backlogMs() + bytes.size / bytesPerFrame * 1000L / sampleRate <= 10_000) { "SPEECH_BACKLOG_EXCEEDED" }
            queue.add(bytes); queuedBytes += bytes.size; changed.signalAll()
            while (backlogMs() > 2_000 && !aborted && failure == null && !done) changed.awaitNanos(10_000_000)
            current(); failure?.let { throw it }; return backlogMs()
        }
    }
    private fun writeContent(audio: AudioTrack, bytes: ByteArray) {
        var offset = 0
        var deadline = now() + 5_000
        while (offset < bytes.size) {
            var started = 0L; var ended = 0L
            val count = synchronized(io) {
                checkRoute(audio)
                if (!firstBufferChecked) {
                    firstBufferChecked = true
                    if (audio.bufferSizeInFrames != sampleRate * bufferMs / 1000) resize(audio, "first_content")
                }
                val actual = audio.bufferSizeInFrames
                if (actual != lastBuffer) {
                    lastBuffer = actual
                    timing("track_buffer_changed", mapOf("actualTrackBufferFrames" to actual))
                }
                if (firstContent) underrunsBeforeContent = audio.underrunCount
                started = now()
                audio.write(bytes, offset, bytes.size - offset, AudioTrack.WRITE_NON_BLOCKING).also { ended = now() }
            }
            check(count >= 0 && count % bytesPerFrame == 0) { "SPEECH_AUDIO_WRITE_FAILED" }
            if (count == 0) {
                check(now() < deadline) { "SPEECH_AUDIO_WRITE_TIMEOUT" }
                Thread.sleep(1); continue
            }
            checkRoute(audio)
            deadline = now() + 5_000
            lock.withLock { writtenFrames += count / bytesPerFrame; queuedBytes -= count; changed.signalAll() }
            if (firstContent) {
                firstContent = false
                timing("first_audio_write", mapOf("firstAudioWriteStartedMonotonicMs" to started,
                    "firstAudioWriteCompletedMonotonicMs" to ended, "underrunsBeforeContent" to underrunsBeforeContent))
            }
            observeHead(audio)
            offset += count
        }
    }
    private fun finish(audio: AudioTrack) {
        checkRoute(audio)
        val target = lock.withLock { writtenFrames }
        val initialHead = observeHead(audio)
        val reported = if (android.os.Build.VERSION.SDK_INT >= 31) audio.startThresholdInFrames else -1
        val threshold = if (reported < 0) audio.bufferSizeInFrames else minOf(reported, audio.bufferSizeInFrames)
        timing("player_eof", mapOf("contentEndFrame" to target, "eofPlaybackHeadFrames" to initialHead,
            "routeSilenceFrames" to routeFrames, "startThresholdFrames" to reported,
            "effectiveStartThresholdOrBufferProxyFrames" to threshold))
        var padded = 0
        // A prewarmed track can have a nonzero head and require rebuffering after
        // its route silence underruns. Top up only the remaining tail, never the
        // content counter/drain target, so short replies also finish in that state.
        val queuedAtEof = max(0L, target - initialHead)
        if (queuedAtEof > 0 && queuedAtEof < threshold) {
            var remaining = (threshold - queuedAtEof).toInt()
            check(remaining <= audio.bufferCapacityInFrames) { "SPEECH_EOF_PADDING_LIMIT" }
            val silence = ByteArray(sampleRate * bytesPerFrame * 20 / 1000)
            val deadline = now() + 5_000
            while (remaining > 0) {
                val count = synchronized(io) {
                    checkRoute(audio)
                    audio.write(silence, 0, minOf(silence.size, remaining * bytesPerFrame), AudioTrack.WRITE_NON_BLOCKING)
                }
                check(count >= 0 && count % bytesPerFrame == 0) { "SPEECH_EOF_PADDING_FAILED" }
                if (count == 0) { check(now() < deadline) { "SPEECH_EOF_PADDING_TIMEOUT" }; Thread.sleep(1); continue }
                remaining -= count / bytesPerFrame; padded += count / bytesPerFrame
            }
        }
        timing("eof_padding", mapOf("eofPaddingFrames" to padded, "contentEndFrame" to target))
        val deadline = now() + 10_000
        while (observeHead(audio) < target) {
            checkRoute(audio)
            if (now() >= deadline) {
                timing("player_drain_timeout", mapOf("drainTimeoutHeadFrames" to head(audio), "contentEndFrame" to target))
                error("SPEECH_PLAYBACK_DRAIN_TIMEOUT")
            }
            Thread.sleep(5)
        }
        checkRoute(audio)
        finalHead = head(audio)
        timing("player_drain_complete", mapOf("playedFrames" to finalHead, "underrunCount" to audio.underrunCount,
            "contentUnderrunDelta" to max(0, audio.underrunCount - underrunsBeforeContent)))
        synchronized(io) { current(audio); drained = true; audio.stop() }
    }
    private fun feed() {
        try {
            val audio = prepare()
            while (true) {
                val bytes = lock.withLock {
                    while (queue.isEmpty() && !closing && !aborted) changed.await()
                    current(audio)
                    if (queue.isEmpty() && closing) null else queue.removeFirst()
                } ?: break
                writeContent(audio, bytes)
            }
            finish(audio)
        } catch (error: Exception) {
            lock.withLock { if (!aborted) failure = error; changed.signalAll() }
        } finally {
            release(flush = aborted || lock.withLock { failure != null })
            lock.withLock { done = true; queue.clear(); queuedBytes = 0; changed.signalAll() }
        }
    }
    private fun release(flush: Boolean) {
        synchronized(io) {
            val audio = track ?: return
            track = null
            if (diagnosticMarkerOwned) runCatching { audio.setPlaybackPositionUpdateListener(null) }
            diagnosticHandlerThread?.quitSafely()
            diagnosticHandlerThread = null
            if (!drained) finalHead = runCatching { head(audio) }.getOrDefault(finalHead)
            if (flush) runCatching { audio.pause(); audio.flush(); metrics["abortFlushSucceeded"] = true }
            runCatching { audio.release(); metrics["releaseSucceeded"] = true }
        }
    }
    fun close(): Long {
        val deadline = System.nanoTime() + 30_000_000_000L
        try {
            lock.withLock {
                closing = true; changed.signalAll()
                while (!done && !aborted) {
                    val remaining = deadline - System.nanoTime()
                    check(remaining > 0) { "SPEECH_PLAYER_CLOSE_TIMEOUT" }
                    changed.awaitNanos(remaining)
                }
                failure?.let { throw it }
            }
            return playedMs()
        } catch (error: Exception) { abort(); throw error }
    }
    fun abort() {
        lock.withLock {
            if (aborted || done) return
            aborted = true; queue.clear(); queuedBytes = 0; changed.signalAll()
        }
        timing("player_abort_requested", mapOf("abortRequestedMonotonicMs" to now()))
        release(flush = true)
        worker.interrupt()
        timing("player_abort_completed", mapOf("abortCompletedMonotonicMs" to now()))
    }
    fun playedMs(): Long = lock.withLock {
        val played = track?.let { runCatching { head(it) }.getOrDefault(finalHead) } ?: finalHead
        max(0, minOf(played, writtenFrames) - routeFrames) * 1000 / sampleRate
    }
}

/**
 * Registry of active [PcmStreamPlayer] sessions, keyed by streamId. All
 * methods are safe to call with unknown ids (write throws, abort no-ops) so
 * races with teardown resolve cleanly.
 */
object PcmStreamManager {
    private val players = java.util.concurrent.ConcurrentHashMap<String, PcmStreamPlayer>()

    @Synchronized fun open(streamId: String, sampleRate: Int, channels: Int, volume: Float) {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        require(streamId.isNotBlank()) { "streamId is required" }
        require(sampleRate == 16000 || sampleRate == 24000 || sampleRate == 48000) {
            "unsupported PCM sample rate $sampleRate"
        }
        require(channels == 1) { "only mono PCM is supported" }
        // Replacing an id is a caller bug, but never leak the old track.
        players.remove(streamId)?.abort()
        players[streamId] = PcmStreamPlayer(streamId, sampleRate, channels, volume)
    }

    fun write(streamId: String, base64: String): Long {
        val player =
                players[streamId] ?: throw IllegalStateException("pcm stream $streamId is not open")
        return player.write(base64)
    }

    fun close(streamId: String): Long {
        val player =
                players[streamId]
                        ?: throw IllegalStateException("pcm stream $streamId is not open")
        return try {
            player.close()
        } finally {
            // Leave a draining player addressable so teardown can still abort
            // it. The conditional remove preserves a replacement with the
            // same id if one was opened while this close was completing.
            players.remove(streamId, player)
        }
    }

    fun abort(streamId: String) {
        val player = players[streamId] ?: return
        player.abort()
        players.remove(streamId, player)
    }

    @Synchronized fun abortAll() {
        val active = players.values.toList()
        players.clear()
        active.forEach { it.abort() }
    }
}
