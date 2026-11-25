package local.aios.glass.meta

import android.content.Context
import android.media.AudioFormat
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit

/** WHIP publication of DAT frames and verified wearable PCM, with no phone camera/mic source. */
internal class WhipPublisher(private val context: Context, private val options: MediaOptions) {
    private val http = OkHttpClient.Builder().connectTimeout(8, TimeUnit.SECONDS).callTimeout(12, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build()
    private var resource: String? = null
    private var call: Call? = null
    private var egl: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var peer: PeerConnection? = null
    private var source: VideoSource? = null
    private var track: VideoTrack? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null
    private var adm: JavaAudioDeviceModule? = null
    private val pcm = ArrayDeque<Byte>()
    @Volatile var failure: String? = null; private set
    @Volatile var connected = false; private set
    @Volatile private var closed = false
    @Volatile var bytesSent = 0L; private set
    private var lastStatsMs = 0L
    private val gathered = CompletableDeferred<Unit>()

    fun audio(bytes: ByteArray) = synchronized(pcm) {
        if (closed) return@synchronized
        if (pcm.size + bytes.size > 32_000) { failure = "AUDIO_BACKPRESSURE"; return@synchronized }
        bytes.forEach { pcm.addLast(it) }
    }

    suspend fun open() = withContext(Dispatchers.IO) {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        egl = EglBase.create()
        adm = JavaAudioDeviceModule.builder(context).setInputSampleRate(16000).setUseStereoInput(false)
            .setUseHardwareAcousticEchoCanceler(false).setUseHardwareNoiseSuppressor(false)
            .setAudioBufferCallback { buffer, format, channels, rate, _, timestamp ->
                // The ADM's synthetic clock runs with AudioRecord disabled. Only
                // the already verified Bluetooth input may fill its outgoing buffer.
                buffer.clear()
                synchronized(pcm) {
                    if (format != AudioFormat.ENCODING_PCM_16BIT || channels != 1 || rate != 16000) failure = "UNSUPPORTED_WEBRTC_AUDIO_FORMAT"
                    while (buffer.hasRemaining()) buffer.put(if (failure == null && pcm.isNotEmpty()) pcm.removeFirst() else 0.toByte())
                }
                timestamp
            }.createAudioDeviceModule().also { it.setAudioRecordEnabled(false) }
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(adm)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl!!.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl!!.eglBaseContext)).createPeerConnectionFactory()
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        }
        peer = factory!!.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
                if (state == PeerConnection.IceConnectionState.FAILED) { connected = false; failure = "WHIP_ICE_FAILED" }
                if (state == PeerConnection.IceConnectionState.CONNECTED || state == PeerConnection.IceConnectionState.COMPLETED) connected = true
                if (state == PeerConnection.IceConnectionState.DISCONNECTED) { connected = false; failure = "WHIP_DISCONNECTED" }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) { if (state == PeerConnection.IceGatheringState.COMPLETE) gathered.complete(Unit) }
            override fun onIceCandidate(candidate: IceCandidate) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) {}
            override fun onRenegotiationNeeded() {}
        }) ?: error("WHIP_PEER_CREATION_FAILED")
        source = factory!!.createVideoSource(false)
        source!!.capturerObserver.onCapturerStarted(true)
        track = factory!!.createVideoTrack("aios-video", source)
        val videoTransceiver = peer!!.addTransceiver(track, RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY))
        val codecs = factory!!.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs
        // Prefer the same H.264 format used by MP4/RTMP/SRT when this phone exposes it.
        videoTransceiver.setCodecPreferences(codecs.sortedBy { if (it.name.equals("H264", true)) 0 else 1 })
        if (options.audio) {
            audioSource = factory!!.createAudioSource(MediaConstraints())
            audioTrack = factory!!.createAudioTrack("aios-audio", audioSource)
            peer!!.addTransceiver(audioTrack, RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY))
        }
        val offer = CompletableDeferred<SessionDescription>()
        peer!!.createOffer(observer(created = { offer.complete(it) }, failed = { offer.completeExceptionally(IllegalStateException(it)) }), MediaConstraints())
        val local = withTimeout(8000) { offer.await() }
        setDescription(local, true)
        withTimeoutOrNull(4000) { gathered.await() }
        ensureActive(); check(!closed) { "CANCELLED" }
        val endpoint = checkNotNull(options.destination)
        val request = Request.Builder().url(endpoint).header("Content-Type", "application/sdp")
        options.token?.let { request.header("Authorization", "Bearer $it") }
        val pending = http.newCall(request.post(peer!!.localDescription.description.toRequestBody("application/sdp".toMediaType())).build())
        call = pending
        pending.execute().use { response ->
            check(response.code == 201) { "WHIP_HTTP_${response.code}" }
            val location = response.header("Location") ?: error("WHIP_LOCATION_MISSING")
            val base = response.request.url
            val resourceUrl = base.resolve(location) ?: error("WHIP_LOCATION_INVALID")
            check(resourceUrl.scheme == base.scheme && resourceUrl.host == base.host && resourceUrl.port == base.port) { "WHIP_CROSS_ORIGIN_RESOURCE" }
            resource = resourceUrl.toString()
            val body = response.body ?: error("WHIP_ANSWER_MISSING")
            check(body.contentLength() < 262144) { "WHIP_ANSWER_INVALID" }
            val input = body.source()
            check(!input.request(262144)) { "WHIP_ANSWER_INVALID" }
            val sdp = input.readUtf8()
            check(sdp.startsWith("v=0")) { "WHIP_ANSWER_INVALID" }
            setDescription(SessionDescription(SessionDescription.Type.ANSWER, sdp), false)
        }
        call = null
        val sender = peer!!.senders.firstOrNull { it.track()?.kind() == "video" } ?: error("WHIP_VIDEO_SENDER_MISSING")
        val parameters = sender.parameters
        parameters.encodings.forEach { it.maxBitrateBps = options.bitrate; it.maxFramerate = options.fps }
        check(sender.setParameters(parameters)) { "WHIP_VIDEO_CONFIG_REJECTED" }
    }

    private fun observer(created: (SessionDescription) -> Unit = {}, done: () -> Unit = {}, failed: (String) -> Unit) = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) = created(sdp)
        override fun onSetSuccess() = done()
        override fun onCreateFailure(message: String) = failed(message)
        override fun onSetFailure(message: String) = failed(message)
    }
    private suspend fun setDescription(sdp: SessionDescription, local: Boolean) {
        val done = CompletableDeferred<Unit>()
        val listener = observer(done = { done.complete(Unit) }, failed = { done.completeExceptionally(IllegalStateException(it)) })
        if (local) peer!!.setLocalDescription(listener, sdp) else peer!!.setRemoteDescription(listener, sdp)
        withTimeout(8000) { done.await() }
    }
    fun video(bytes: ByteArray, width: Int, height: Int, timestampNs: Long) {
        check(!closed) { "CANCELLED" }
        require(bytes.size == width * height * 3 / 2) { "INVALID_VIDEO_FRAME" }
        val y = width * height
        val buffer = ByteBuffer.allocateDirect(bytes.size).put(bytes).apply { flip() }
        fun plane(start: Int, size: Int) = buffer.duplicate().apply { position(start); limit(start + size) }.slice()
        val i420 = JavaI420Buffer.wrap(width, height, plane(0, y), width, plane(y, y / 4), width / 2, plane(y + y / 4, y / 4), width / 2, null)
        val frame = VideoFrame(i420, 0, timestampNs)
        try { source!!.capturerObserver.onFrameCaptured(frame) } finally { frame.release() }
        val now = android.os.SystemClock.elapsedRealtime()
        if (now - lastStatsMs >= 1000) {
            lastStatsMs = now
            peer?.getStats { report ->
                if (!closed) bytesSent = report.statsMap.values.filter { it.type == "outbound-rtp" }
                    .sumOf { (it.members["bytesSent"] as? Number)?.toLong() ?: 0L }
            }
        }
    }
    fun interrupt() { closed = true; call?.cancel() }
    suspend fun close() = withContext(Dispatchers.IO + NonCancellable) {
        closed = true; call?.cancel(); call = null
        source?.capturerObserver?.onCapturerStopped()
        peer?.close(); peer?.dispose(); peer = null
        track?.dispose(); source?.dispose(); track = null; source = null
        audioTrack?.dispose(); audioSource?.dispose(); audioTrack = null; audioSource = null
        factory?.dispose(); factory = null; adm?.release(); adm = null; egl?.release(); egl = null
        synchronized(pcm) { pcm.clear() }
        resource?.let { url ->
            runCatching {
                val request = Request.Builder().url(url).delete()
                options.token?.let { request.header("Authorization", "Bearer $it") }
                http.newBuilder().callTimeout(3, TimeUnit.SECONDS).build().newCall(request.build()).execute().close()
            }
        }
        resource = null; http.connectionPool.evictAll(); http.dispatcher.executorService.shutdown()
    }
}
