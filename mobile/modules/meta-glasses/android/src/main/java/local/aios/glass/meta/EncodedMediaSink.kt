package local.aios.glass.meta

import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaMuxer
import android.util.Size
import io.github.thibaultbee.streampack.data.Config
import io.github.thibaultbee.streampack.data.AudioConfig
import io.github.thibaultbee.streampack.data.VideoConfig
import io.github.thibaultbee.streampack.internal.data.Frame
import io.github.thibaultbee.streampack.internal.data.Packet
import io.github.thibaultbee.streampack.internal.endpoints.ILiveEndpoint
import io.github.thibaultbee.streampack.internal.muxers.IMuxer
import io.github.thibaultbee.streampack.internal.muxers.IMuxerListener
import io.github.thibaultbee.streampack.internal.muxers.flv.FlvMuxer
import io.github.thibaultbee.streampack.internal.muxers.ts.TSMuxer
import io.github.thibaultbee.streampack.internal.muxers.ts.data.TsServiceInfo
import kotlinx.coroutines.*
import java.io.File
import java.nio.ByteBuffer

/** Muxing and network publication run on the media worker, never a DAT callback. */
internal class EncodedMediaSink(private val options: MediaOptions, private val file: File, private val reconnecting: (String) -> Unit = {}) {
    @Volatile private var closed = false
    private var mp4: MediaMuxer? = null
    private var muxer: IMuxer? = null
    @Volatile private var endpoint: ILiveEndpoint? = null
    private val formats = mutableMapOf<Boolean, MediaFormat>()
    private val tracks = mutableMapOf<Boolean, Int>()
    private var started = false
    private var videoStarted = false
    var sizeLimited = false; private set
    var bytes = 0L; private set
    var reconnects = 0; private set

    suspend fun open() {
        if (options.kind == "recording") {
            file.parentFile?.mkdirs()
            mp4 = MediaMuxer(file.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        } else connect()
    }

    private suspend fun connect() {
        check(!closed) { "CANCELLED" }
        val url = checkNotNull(options.destination)
        val output = if (url.startsWith("srt:")) OwnedSrtEndpoint() else OwnedRtmpEndpoint()
        endpoint = output
        output.configure(options.bitrate + if (options.audio) 64000 else 0)
        withTimeout(10_000) { output.connect(url); output.startStream() }
        val configs = mutableListOf<Config>(VideoConfig(startBitrate = options.bitrate,
            resolution = Size(options.width, options.height), fps = options.fps))
        if (options.audio) configs += AudioConfig(sampleRate = 16000, channelConfig = android.media.AudioFormat.CHANNEL_IN_MONO, startBitrate = 64000)
        val mux: IMuxer = if (url.startsWith("srt:")) TSMuxer(initialTsServiceInfo = TsServiceInfo(
            TsServiceInfo.ServiceType.ADVANCED_CODEC_DIGITAL_SDTV, 1, "AIOS", "AIOS")) else FlvMuxer(writeToFile = false)
        mux.listener = object : IMuxerListener {
            override fun onOutputFrame(packet: Packet) { check(output.isConnected) { "STREAM_DISCONNECTED" }; output.write(packet) }
        }
        val pids = mux.addStreams(configs)
        tracks[false] = pids.getValue(configs[0])
        if (options.audio) tracks[true] = pids.getValue(configs[1])
        mux.startStream(); muxer = mux
        started = true; videoStarted = false
    }

    fun format(audio: Boolean, format: MediaFormat) {
        check(!formats.containsKey(audio)) { "ENCODER_FORMAT_CHANGED" }
        formats[audio] = format
        mp4?.let {
            tracks[audio] = it.addTrack(format)
            if (formats.containsKey(false) && (!options.audio || formats.containsKey(true))) { it.start(); started = true }
        }
    }

    suspend fun write(audio: Boolean, buffer: ByteBuffer, info: MediaCodec.BufferInfo): Boolean {
        if (!started || info.size <= 0 || (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) return false
        val key = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
        if (!videoStarted) { if (audio || !key) return false; videoStarted = true }
        if (options.kind == "recording" && bytes + info.size + 512 * 1024 >= options.maxBytes) { sizeLimited = true; return false }
        require(bytes + info.size < options.maxBytes) { "MEDIA_SIZE_LIMIT" }
        val slice = buffer.duplicate().apply { position(info.offset); limit(info.offset + info.size) }.slice()
        mp4?.writeSampleData(tracks.getValue(audio), slice, MediaCodec.BufferInfo().apply { set(0, info.size, info.presentationTimeUs, info.flags) })
        if (muxer != null) {
            try {
                muxer!!.encode(Frame(slice, info.presentationTimeUs, isKeyFrame = key || audio, format = formats.getValue(audio)), tracks.getValue(audio))
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                var failure: Exception = error
                while (true) {
                    if (closed) throw CancellationException("STREAM_STOPPED")
                    if (++reconnects > 3) throw IllegalStateException("STREAM_RECONNECT_EXHAUSTED", failure)
                    reconnecting("STREAM_CONNECTION_LOST: ${failure.javaClass.simpleName}: ${failure.message}")
                    runCatching { endpoint?.disconnect(); endpoint?.release() }
                    muxer?.stopStream(); muxer?.release(); muxer = null
                    delay((reconnects * 500).toLong())
                    try { connect(); break } catch (e: Exception) { failure = e }
                }
                return false // The next accepted frame must be a fresh keyframe.
            }
        }
        bytes += info.size
        return true
    }

    fun interruptNetwork() { closed = true; runCatching { endpoint?.disconnect() } }
    suspend fun close(): Unit = withContext(NonCancellable) {
        var error: Throwable? = null
        try { if (started) mp4?.stop() } catch (e: Throwable) { error = e }
        finally { mp4?.release(); mp4 = null }
        runCatching { muxer?.stopStream(); muxer?.release() }; muxer = null
        runCatching { endpoint?.stopStream() }; runCatching { endpoint?.disconnect() }; runCatching { endpoint?.release() }; endpoint = null
        started = false
        error?.let { throw it }
    }
}
