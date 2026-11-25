package local.aios.glass.speech

import android.content.Context
import android.os.SystemClock
import com.k2fsa.sherpa.onnx.*
import local.aios.glass.audio.SelectedBluetoothAudio
import java.io.File
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONObject
import com.konovalov.vad.silero.Vad
import com.konovalov.vad.silero.VadSilero
import com.konovalov.vad.silero.config.FrameSize
import com.konovalov.vad.silero.config.Mode
import com.konovalov.vad.silero.config.SampleRate

/** One bounded tap of verified glasses PCM; the phone microphone only via SelectedBluetoothAudio's explicit fallback. */
object D21VoiceCapture {
    @Volatile private var running = false
    @Volatile private var epoch = 0L
    @Volatile private var paused = false
    @Volatile private var playback = false
    /** A 「助手音色」 sample is on the speaker (setSampleOutput). */
    @Volatile private var sampleOutput = false
    @Volatile private var listenAfter = 0L
    @Volatile private var continuousUntil = 0L
    /** Set when a reply's speech request starts; protects the reply before its first PCM. */
    @Volatile private var outputRequestedAt = 0L
    /** The current utterance began without a wake word and is not yet announced to JS (D21BargeInGate). */
    @Volatile private var tentative = false
    private var tentativeDuringPlayback = false
    private var tentativeOnsetVoicedMs = 0
    private var tentativeTiming: Map<String, Any> = emptyMap()
    private var tentativeStartedAtWallMs = 0L
    @Volatile private var resetRequested = false
    @Volatile private var sink: ((Map<String, Any>) -> Unit)? = null
    // Experience names as extra wake keywords (对话路由 §7); swapped in on the worker thread.
    @Volatile private var wakeNames: D21WakeNames.Result = D21WakeNames.Result(emptyList(), emptyMap())
    @Volatile private var wakeNamesRevision = 0L
    private var appliedWakeNamesRevision = -1L
    @Volatile private var nameKeywords: Set<String> = emptySet()
    // Built-in wake word boost/threshold (D21KwsTuning); a change rebuilds the spotter on the worker thread.
    @Volatile private var kwsTuning: D21KwsTuning.Tuning? = null
    @Volatile private var kwsTuningRevision = 0L
    private var appliedKwsTuningRevision = -1L
    @Volatile private var appliedKwsTuning: D21KwsTuning.Tuning? = null
    private var kwsDir: File? = null
    /** Unwoken follow-up listening after a reply or final; the Hub keeps its own keep-alive window. */
    @Volatile private var followupWindowMs = 20_000L
    private var worker: Thread? = null
    private data class PcmChunk(val bytes: ByteArray, val readCompletedMonotonicMs: Long, val enqueuedMonotonicMs: Long, val audioOrigin: D21AudioOrigin?)
    private var processedAudioOrigin: D21AudioOrigin? = null
    @Volatile private var utteranceAudioOrigin: D21AudioOrigin? = null
    private val queue = ArrayBlockingQueue<PcmChunk>(100)
    private var spotter: KeywordSpotter? = null
    private var kwsStream: OnlineStream? = null
    private var asr: OnlineRecognizer? = null
    private var asrStream: OnlineStream? = null
    /**
     * Audio kept from before an utterance opens. KWS fires only after the wake phrase ends: on
     * the glasses, speech onset to the hit was ~0.85 s for 「可乐」 and ~1.15 s for 「你好可乐」
     * (05:01–05:03 logs), so the old 600 ms cut into the wake word and its last syllable fused
     * with the request (「(可)乐十五加…」 → 「落实五千…」). A KWS-opened utterance now gets enough
     * to hold the whole wake phrase, which [D21WakeWords.stripOnsetWake] then removes. A VAD-opened
     * one (follow-up, barge-in) keeps 600 ms: its onset is detected ~130 ms after speech starts,
     * and more pre-roll there would mostly add echo/noise that the barge-in gate reads as text.
     */
    private const val WAKE_PRE_ROLL_MS = 1800
    private const val VAD_PRE_ROLL_MS = 600
    private const val WAKE_PRE_ROLL_SAMPLES = WAKE_PRE_ROLL_MS * 16
    private const val VAD_PRE_ROLL_SAMPLES = VAD_PRE_ROLL_MS * 16
    private val preRoll = ArrayDeque<FloatArray>()
    private var preRollSamples = 0
    /** Wake keyword KWS heard when it opened the current utterance ("" for VAD-opened ones). */
    private var onsetWakeKeyword = ""
    private var utterance: String? = null
    private var startedAt = 0L
    private val endpoint = D21SpeechEndpoint()
    private val turnSense = D21TurnSenseClient()
    private val anticipation = D21AnticipationClient()
    private val cloudAsr = D21CloudAsrClient()
    private val cloudGeneration = AtomicLong(0)
    @Volatile private var cloudSeed: ByteArrayOutputStream? = null
    @Volatile private var cloudTurnId: String? = null
    private var cloudTurnTicket = 0L
    @Volatile private var shadowHypothesesEnabled = false
    // Runtime Chat input preparation only needs decoded partial observations; no predictor or shadow ASR.
    @Volatile private var preparationObservationsEnabled = false
    private val shadowLock = Any()
    @Volatile private var shadow: ShadowMirror? = null
    @Volatile private var shadowResourceRetirement: Thread? = null
    private val retiredShadows = ArrayList<ShadowMirror>()
    private var shadowReply: ShadowResult? = null
    private var shadowSpeechGeneration = 0L
    private data class ShadowFrame(val pcm: ByteArray, val text: String, val revision: Long,
        val audioMs: Long, val silenceMs: Long, val speaking: Boolean, val caughtUp: Boolean, val cutMs: Long, val speechGeneration: Long)
    private data class ShadowResult(val owner: ShadowMirror, val source: ShadowFrame, val id: String, val text: String)

    /** One owner per stream; CPU recognizer weights are shared, stream state never is. */
    private class ShadowMirror(private val recognizer: OnlineRecognizer, private val seed: ByteArray,
        private val seedCutMs: Long, private val result: (ShadowResult) -> Unit) {
        private val frames = ArrayBlockingQueue<ShadowFrame>(10)
        private val admission = Any()
        @Volatile private var active = true
        private var queuedSamples = 0
        private val identity = UUID.randomUUID().toString()
        val worker = Thread({ run() }, "D21ShadowAsr").apply { isDaemon = true; priority = Thread.MIN_PRIORITY }
        fun start() { worker.start() }
        fun cancel() { synchronized(admission) { active = false; frames.clear(); queuedSamples = 0 }; worker.interrupt() }
        fun join() { worker.join() }
        fun offer(frame: ShadowFrame) {
            synchronized(admission) {
                if (!active) return
                val count = frame.pcm.size / 2
                if (queuedSamples + count > 3200 || !frames.offer(frame)) { cancel(); return }
                queuedSamples += count
            }
        }
        private fun fresh(cut: Long) = active && SystemClock.elapsedRealtime() - cut in 0..200
        private fun run() {
            var stream: OnlineStream? = null
            // Includes pre-roll. A full buffer disables only this optional turn.
            val pcm = ByteArray(640000)
            var size = 0
            fun append(bytes: ByteArray): Boolean {
                if (size + bytes.size > pcm.size) return false
                bytes.copyInto(pcm, size); size += bytes.size; return true
            }
            fun decode(bytes: ByteArray, cut: Long): Boolean {
                for (offset in bytes.indices step 640) {
                    if (!fresh(cut)) return false
                    val end = minOf(bytes.size, offset + 640)
                    val samples = FloatArray((end - offset) / 2) { i ->
                        val at = offset + i * 2
                        ((bytes[at].toInt() and 255) or (bytes[at + 1].toInt() shl 8)).toShort() / 32768f
                    }
                    stream!!.acceptWaveform(samples, 16000)
                    while (recognizer.isReady(stream!!)) {
                        if (!fresh(cut)) return false
                        recognizer.decode(stream!!)
                    }
                }
                return fresh(cut)
            }
            try {
                if (!append(seed) || !fresh(seedCutMs)) return
                stream = recognizer.createStream("")
                if (!decode(seed, seedCutMs)) return
                var testedPause = false
                var attempts = 0
                while (active) {
                    val frame = frames.poll(100, TimeUnit.MILLISECONDS) ?: continue
                    synchronized(admission) { queuedSamples = maxOf(0, queuedSamples - frame.pcm.size / 2) }
                    if (!fresh(frame.cutMs) || !append(frame.pcm)) break
                    var rebuilt = false
                    if (frame.speaking) {
                        testedPause = false
                        if (stream == null && attempts < 2) {
                            stream = recognizer.createStream("")
                            if (!decode(pcm.copyOf(size), frame.cutMs)) break
                            rebuilt = true
                        }
                    }
                    if (stream == null) continue
                    if (!rebuilt && !decode(frame.pcm, frame.cutMs)) break
                    if (!frame.speaking && frame.silenceMs >= 200 && frame.caughtUp && frames.isEmpty() &&
                        !testedPause && attempts < 2 && frame.text.isNotBlank() && fresh(frame.cutMs)) {
                        testedPause = true; attempts++
                        stream!!.acceptWaveform(FloatArray(5120), 16000)
                        while (recognizer.isReady(stream!!)) {
                            if (!fresh(frame.cutMs)) break
                            recognizer.decode(stream!!)
                        }
                        if (!fresh(frame.cutMs)) break
                        val text = D21WakeWords.stripPrefix(recognizer.getResult(stream!!).text)
                        stream!!.release(); stream = null // Padded state never consumes later real PCM.
                        if (text.isNotBlank()) result(ShadowResult(this, frame, "$identity:$attempts", text))
                        if (attempts >= 2) break
                    }
                }
            } catch (_: InterruptedException) {
                // Lifecycle retirement invalidates metadata before waiting for JNI.
            } catch (_: Throwable) {
                // Optional mirror failure must never reset the official recognizer.
            } finally { active = false; stream?.release(); synchronized(admission) { frames.clear(); queuedSamples = 0 } }
        }
    }
    private data class PreparationText(val text: String, val revision: Long, val identity: String)
    private data class AnticipationSource(val text: PreparationText, val audioTimeMs: Long, val cutMonotonicMs: Long)
    private class AnticipationTurn(val id: String, val ticket: Long) {
        val pcm = ByteArray(3200)
        val speech = ArrayList<Boolean>(5)
        var filled = 0
        var sequence = 0L
    }
    private data class AnticipationReply(val turn: AnticipationTurn, val source: AnticipationSource,
        val result: D21AnticipationClient.Result?)
    @Volatile private var anticipationTurn: AnticipationTurn? = null
    private val anticipationReplies = ArrayBlockingQueue<AnticipationReply>(2)
    @Volatile private var anticipationDeferredHint: AnticipationReply? = null
    private val anticipationCancels = AtomicLong()
    private val anticipationHints = AtomicLong()
    private val anticipationEmitted = AtomicLong()
    private val anticipationRevisionRejected = AtomicLong()
    private val anticipationStaleRejected = AtomicLong()
    private val anticipationCaughtUpRejected = AtomicLong()
    private val anticipationQueuedChunks = AtomicLong()
    @Volatile private var anticipationStopReason = "not_started"
    private var preparationText = PreparationText("", 0, "")
    private var lastObservationMs = -100L
    private var lastObservationSpeaking = false
    private data class EndpointReply(val epoch: Long, val utteranceId: String, val candidate: Long,
        val result: D21TurnSenseClient.Result?)
    private val endpointReply = AtomicReference<EndpointReply?>(null)
    private val endpointAudio = ByteArray(256000) // At most the last eight seconds, PCM16/16k mono.
    private var endpointAudioSize = 0
    private var endpointAudioWrite = 0
    private var lastSpeechReadCompletedMs = 0L
    private var utteranceDecodeMs = 0L
    private var voicedMs = 0
    private var utteranceVoicedMs = 0
    /** Energy of the voiced samples since speech began (own-voice loudness, design 对话路由 11.7). */
    private var speechSumSq = 0.0
    private var speechSamples = 0
    private var partial = ""
    private var vad: VadSilero? = null
    private val vadFrame = FloatArray(512)
    private var vadFill = 0
    private var vadSpeech = false
    private var vadKnown = false
    @Volatile private var pcmChunks = 0L
    @Volatile private var processedPcmChunks = 0L
    @Volatile private var kwsPcmChunks = 0L
    @Volatile private var playbackPcmChunks = 0L
    @Volatile private var wakes = 0L
    @Volatile private var finals = 0L
    @Volatile private var interruptions = 0L
    @Volatile private var lastState = "off"
    private var serial = 0L
    @Volatile private var lastPcmAt = 0L
    @Volatile private var lastAcceptedPcmMonotonicMs = 0L
    @Volatile private var lastProcessedPcmMonotonicMs = 0L
    private var firstVadSpeechMonotonicMs = 0L
    private var firstVadSpeechPcmReadCompletedMonotonicMs = 0L

    /** Cheap lifecycle guard for optional work that must not outlive this voice session. */
    fun isActiveGeneration(expected: Long): Boolean = running && !paused && epoch == expected

    /** The bridge supplies only the currently authenticated paired Gateway. */
    fun configureEndpoint(gatewayUrl: String?, deviceCredential: String?, enabled: Boolean) {
        turnSense.configure(gatewayUrl, deviceCredential, enabled)
        endpointReply.set(null)
        endpoint.invalidateCandidate()
    }

    fun configureCloudAsr(gatewayUrl: String?, deviceCredential: String?, enabled: Boolean) {
        cloudAsr.configure(gatewayUrl, deviceCredential, enabled) {
            cloudGeneration.incrementAndGet()
            cloudSeed = null
            cloudTurnId = null
        }
    }

    private fun cancelCloudAsr() {
        cloudGeneration.incrementAndGet()
        cloudAsr.cancelAll()
        cloudSeed = null
        cloudTurnId = null
    }

    private fun appendCloudPcm(pcm: ByteArray) {
        val id = cloudTurnId ?: return
        val seed = cloudSeed
        if (seed != null) {
            if (seed.size()+pcm.size <= 22*32000) seed.write(pcm)
            else { cloudSeed = null; cloudTurnId = null }
        } else cloudAsr.pcm(id, pcm)
    }

    private fun startAcceptedCloudAsr() {
        if (tentative) return
        val id = cloudTurnId ?: return
        val seed = cloudSeed ?: return
        cloudSeed = null
        // Cloud is optional. It must never throw through the existing capture worker.
        try { cloudAsr.begin(id, seed.toByteArray(), cloudTurnTicket) }
        catch (_: Exception) { cloudAsr.cancel(id) }
    }

    /**
     * Experience names as extra wake keywords plus the unwoken follow-up window.
     * Names that cannot be expressed in the model's tokens are reported, never guessed.
     */
    fun configureAddressing(context: Context, names: List<String>, followupMs: Long): Map<String, Any> {
        followupWindowMs = followupMs.coerceIn(0L, 120_000L)
        val tokens = D21WakeNames.parseTokens(context.assets.open("aios-kws/tokens.txt").bufferedReader().use { it.readText() })
        val result = D21WakeNames.build(names.take(64), tokens, D21WakeNames.icuPinyin())
        if (result.phrases != wakeNames.phrases) {
            wakeNames = result
            wakeNamesRevision++
        }
        return mapOf("accepted" to result.phrases.map { it.keyword }, "rejected" to result.rejected,
            "followupWindowMs" to followupWindowMs)
    }

    /** Worker thread only: the KWS stream carries the extra keywords from its creation. */
    private fun createKwsStream(detector: KeywordSpotter): OnlineStream {
        val names = wakeNames
        appliedWakeNamesRevision = wakeNamesRevision
        if (names.phrases.isNotEmpty()) {
            try {
                val stream = detector.createStream(names.spec)
                nameKeywords = names.phrases.map { it.keyword }.toSet()
                return stream
            } catch (error: Throwable) {
                android.util.Log.w("AIOS_D21_VOICE", "wake names rejected by KWS: ${error.message}")
            }
        }
        nameKeywords = emptySet()
        return detector.createStream()
    }

    /** Current tuning; loaded once from SharedPreferences so it survives an app restart. */
    fun kwsTuning(context: Context): D21KwsTuning.Tuning = kwsTuning ?: synchronized(this) {
        kwsTuning ?: D21KwsTuning.load(context.getSharedPreferences(D21KwsTuning.PREFS, Context.MODE_PRIVATE)).also { kwsTuning = it }
    }

    /** Persists the built-in wake words' boost/threshold; a running worker rebuilds its spotter between utterances. */
    fun setKwsTuning(context: Context, boost: Double, threshold: Double): Map<String, Any> {
        val tuning = D21KwsTuning.validate(boost, threshold)
        D21KwsTuning.save(context.getSharedPreferences(D21KwsTuning.PREFS, Context.MODE_PRIVATE), tuning)
        kwsTuning = tuning
        kwsTuningRevision++
        android.util.Log.i("AIOS_D21_VOICE", "kws tuning boost=${tuning.boost} threshold=${tuning.threshold} running=$running")
        return mapOf("kwsBoost" to tuning.boost, "kwsThreshold" to tuning.threshold, "default" to tuning.isDefault,
            "persisted" to true, "appliesTo" to D21WakeWords.keywords, "running" to running)
    }

    /**
     * Worker thread or start() only. The default tuning uses the verified bundled keywords.txt
     * unchanged; any other value writes keywords.tuned.txt beside it (see D21KwsTuning on why
     * a createStream spec cannot override a built-in word).
     */
    private fun createSpotter(context: Context, dir: File, config: OnlineModelConfig): KeywordSpotter {
        val tuning = kwsTuning(context)
        appliedKwsTuningRevision = kwsTuningRevision
        val bundled = File(dir, "keywords.txt")
        fun build(file: File) = KeywordSpotter(null, KeywordSpotterConfig(modelConfig = config,
            keywordsFile = file.absolutePath, numTrailingBlanks = 2))
        if (!tuning.isDefault) {
            try {
                val tuned = File(dir, "keywords.tuned.txt")
                tuned.writeText(D21KwsTuning.keywordsText(bundled.readText(), tuning))
                return build(tuned).also { appliedKwsTuning = tuning }
            } catch (error: Throwable) {
                android.util.Log.w("AIOS_D21_VOICE", "kws tuning rejected, using bundled keywords: ${error.message}")
            }
        }
        return build(bundled).also { appliedKwsTuning = D21KwsTuning.DEFAULT }
    }
    private var kwsModelConfig: OnlineModelConfig? = null
    private fun currentKwsTuning(): D21KwsTuning.Tuning = kwsTuning
        ?: runCatching { kwsTuning(com.mentra.bluetoothsdk.Bridge.getContext()) }.getOrDefault(D21KwsTuning.DEFAULT)

    /** Opt-in only. Changing configuration starts prediction on the next awakened utterance. */
    fun configureAnticipation(gatewayUrl: String?, deviceCredential: String?, enabled: Boolean) {
        anticipation.configure(gatewayUrl, deviceCredential, enabled)
        cancelAnticipation("configuration")
    }

    /** Emits partial observations for owner-aware Runtime input preparation; default off. */
    fun configurePreparationObservations(enabled: Boolean) {
        preparationObservationsEnabled = enabled
    }

    /** Default-off beta; takes effect on the next awakened utterance. */
    fun configureShadowHypotheses(enabled: Boolean) {
        shadowHypothesesEnabled = enabled
        cancelShadow()
    }

    private fun cancelShadow() {
        synchronized(shadowLock) {
            shadow?.let { it.cancel(); retiredShadows.add(it) }
            shadow = null; shadowReply = null
            retiredShadows.removeAll { !it.worker.isAlive }
        }
    }

    private fun beginShadow(seed: ByteArray, cut: Long, generation: Long, ownerUtterance: String) {
        synchronized(shadowLock) {
            retiredShadows.removeAll { !it.worker.isAlive }
            if (!running || paused || resetRequested || epoch != generation || utterance != ownerUtterance ||
                !shadowHypothesesEnabled || retiredShadows.isNotEmpty() || shadow != null || shadowResourceRetirement?.isAlive == true) return
            val mirror = ShadowMirror(asr!!, seed, cut) { reply ->
                synchronized(shadowLock) {
                    if (shadow === reply.owner && shadowReply == null) shadowReply = reply
                }
            }
            shadow = mirror
            mirror.start()
        }
    }

    /** Deliver only on a newly completed main-ASR frame, with the original basis. */
    private fun processShadow(chunk: PcmChunk, speaking: Boolean, wasAwake: Boolean) {
        if (!shadowHypothesesEnabled) return
        val state = endpoint.snapshot()
        if (speaking) shadowSpeechGeneration++
        synchronized(shadowLock) {
            val reply = shadowReply
            if (reply != null) {
                val age = SystemClock.elapsedRealtime() - reply.source.cutMs
                if (reply.owner !== shadow || age !in 0..200 || speaking || reply.source.speechGeneration != shadowSpeechGeneration ||
                    preparationText.revision != reply.source.revision || preparationText.text != reply.source.text) shadowReply = null
                else if (queue.isEmpty()) {
                    val fields = preparationFields(speaking, reply.source.cutMs)
                    if (fields["caughtUp"] == true && fields["ageMs"] as Long in 0..200 && state.silenceMs >= 200) {
                        shadowReply = null
                        emit("asr_hypothesis", fields + mapOf(
                            "hypothesisId" to reply.id, "sourceRevision" to reply.source.revision,
                            "sourceText" to reply.source.text, "sourceAudioTimeMs" to reply.source.audioMs,
                            "text" to reply.text))
                    }
                }
            }
            if (wasAwake) shadow?.offer(ShadowFrame(chunk.bytes, preparationText.text, preparationText.revision,
                state.durationMs, state.silenceMs, speaking, queue.isEmpty(), chunk.readCompletedMonotonicMs, shadowSpeechGeneration))
        }
    }

    private fun cancelAnticipation(reason: String = "lifecycle") {
        synchronized(anticipationReplies) {
            if (anticipationTurn != null) { anticipationCancels.incrementAndGet(); anticipationStopReason = reason }
            anticipationTurn = null
            anticipationReplies.clear()
            anticipationDeferredHint = null
            anticipation.cancel()
        }
    }

    private fun updatePreparationText(text: String): Boolean {
        val normalized = D21WakeWords.stripPrefix(text)
        if (normalized == preparationText.text) return false
        val hash = MessageDigest.getInstance("SHA-256").digest(normalized.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        preparationText = PreparationText(normalized, preparationText.revision + 1, hash)
        return true
    }

    private fun preparationFields(speaking: Boolean, cutMonotonicMs: Long): Map<String, Any> {
        val now = SystemClock.elapsedRealtime()
        val endpointState = endpoint.snapshot()
        return mapOf("utteranceId" to utterance!!, "text" to preparationText.text,
            "revision" to preparationText.revision, "audioTimeMs" to endpointState.durationMs,
            "silenceMs" to endpointState.silenceMs,
            "speaking" to speaking, "caughtUp" to queue.isEmpty(), "nativeMonotonicMs" to now,
            "sourceCutMonotonicMs" to cutMonotonicMs, "ageMs" to (now - cutMonotonicMs).coerceAtLeast(0))
    }

    /** Called on the ASR worker only, after real decoding. Never contributes to endpoint/final decisions. */
    private fun processAnticipation(chunk: PcmChunk, vadStates: ByteArray?, previousText: PreparationText,
        speaking: Boolean, changed: Boolean, wasAwake: Boolean) {
        if (!anticipation.enabled() && !shadowHypothesesEnabled && !preparationObservationsEnabled) return
        val audioMs = endpoint.snapshot().durationMs
        // Quiet observations follow received PCM so a short private stability
        // window is not delayed by the speech cadence. No timer invents frames.
        val observationIntervalMs = if (speaking) 100 else 20
        if (changed || speaking != lastObservationSpeaking || audioMs - lastObservationMs >= observationIntervalMs) {
            emit("preparation_observation", preparationFields(speaking, chunk.readCompletedMonotonicMs))
            lastObservationMs = audioMs; lastObservationSpeaking = speaking
        }
        if (!anticipation.enabled()) return
        // Only the ASR worker may publish a returned hint, using the current decoded text.
        fun consumeReply(reply: AnticipationReply, firstSeen: Boolean) {
            if (reply.turn !== anticipationTurn) return
            if (reply.result == null || reply.result.status == "reset_required") cancelAnticipation("http_failed")
            else reply.result.hint?.let { hint ->
                if (firstSeen) anticipationHints.incrementAndGet()
                val now = SystemClock.elapsedRealtime()
                val age = now - reply.source.cutMonotonicMs
                // The forecast concerns timing, not words. Keep its original source
                // alongside the current decoded text; neither clock nor lease is renewed.
                if (age !in 0..200 || age >= hint.leaseMs) anticipationStaleRejected.incrementAndGet()
                else if (!queue.isEmpty()) {
                    if (firstSeen) anticipationCaughtUpRejected.incrementAndGet()
                    anticipationDeferredHint = reply // Metadata only; its original200ms deadline still applies.
                }
                else {
                    if (emit("anticipation", preparationFields(speaking, reply.source.cutMonotonicMs) + mapOf(
                        "sourceRevision" to reply.source.text.revision, "sourceText" to reply.source.text.text,
                        "sourceTextIdentity" to reply.source.text.identity, "sourceAudioTimeMs" to reply.source.audioTimeMs,
                        "hintId" to hint.id, "score" to hint.score, "ageMs" to age,
                        "remainingLeaseMs" to (hint.leaseMs - age), "nativeMonotonicMs" to now))) anticipationEmitted.incrementAndGet()
                }
            }
        }
        val deferred = anticipationDeferredHint
        anticipationDeferredHint = null
        if (deferred != null) consumeReply(deferred, false)
        while (true) consumeReply(anticipationReplies.poll() ?: break, true)
        val turn = anticipationTurn ?: return
        if (!wasAwake) return // KWS pre-roll and wake chunk are not part of the turn audio clock.
        if (vadStates == null || turn.filled + chunk.bytes.size >= 6400) {
            cancelAnticipation("pcm_bound"); return
        }
        // A briefly queued20ms capture chunk is not packet loss. Keep its original source clock.
        val sourceAge = SystemClock.elapsedRealtime() - chunk.readCompletedMonotonicMs
        if (sourceAge !in 0..200) { anticipationStaleRejected.incrementAndGet(); cancelAnticipation("pcm_stale"); return }
        if (!queue.isEmpty()) anticipationQueuedChunks.incrementAndGet()
        for (sample in vadStates.indices) {
            turn.pcm[turn.filled++] = chunk.bytes[sample * 2]
            turn.pcm[turn.filled++] = chunk.bytes[sample * 2 + 1]
            if (turn.filled % 640 == 0) {
                // A 20ms frame holds only a completed Silero result, never invented silence.
                if (vadStates[sample] < 0) { cancelAnticipation("vad_unknown"); return }
                turn.speech.add(vadStates[sample] == 1.toByte())
            }
            if (turn.filled == 3200) {
                val end = (turn.sequence + 1) * 100
                val remainder = vadStates.size - sample - 1
                // A partial decoded beyond the cut cannot identify this earlier audio packet.
                val sourceText = if (remainder == 0) preparationText else previousText
                val cut = chunk.readCompletedMonotonicMs - (remainder + 15) / 16
                val source = AnticipationSource(sourceText, end, cut)
                if (turn !== anticipationTurn || !anticipation.submit(turn.id, turn.sequence, end,
                        turn.pcm.copyOf(), turn.speech.toList(), cut, turn.ticket) { result ->
                            synchronized(anticipationReplies) {
                                if (turn === anticipationTurn && !anticipationReplies.offer(AnticipationReply(turn, source, result)))
                                    cancelAnticipation("reply_bound")
                            }
                        }) { cancelAnticipation("http_refused"); return }
                turn.sequence++; turn.filled = 0; turn.speech.clear()
            }
        }
    }

    private fun cancelEndpoint() { turnSense.cancel(); endpointReply.set(null) }

    private fun appendEndpointAudio(bytes: ByteArray) {
        for (value in bytes) {
            endpointAudio[endpointAudioWrite] = value
            endpointAudioWrite = (endpointAudioWrite + 1) % endpointAudio.size
        }
        endpointAudioSize = minOf(endpointAudio.size, endpointAudioSize + bytes.size)
    }

    private fun endpointPcm(): ByteArray {
        val start = (endpointAudioWrite - endpointAudioSize + endpointAudio.size) % endpointAudio.size
        return ByteArray(endpointAudioSize) { endpointAudio[(start + it) % endpointAudio.size] }
    }

    private fun emit(type: String, fields: Map<String, Any> = emptyMap(), audioOrigin: D21AudioOrigin? = utteranceAudioOrigin): Boolean {
        val eventGeneration = epoch
        val utteranceEvent = type in setOf("utterance_start", "utterance_wake", "interrupted", "partial", "final", "preparation_observation", "anticipation", "asr_hypothesis")
        fun valid() = running && epoch == eventGeneration && (!utteranceEvent || (!paused && !resetRequested))
        if (!valid()) return false
        if (D21KwsDebugCapture.active && type in setOf("utterance_start", "utterance_wake", "final", "abandoned", "interrupted", "error"))
            D21KwsDebugCapture.onVoiceEvent(type, fields)
        // A tentative utterance stays native-only until D21BargeInGate accepts it.
        if (tentative && type in setOf("partial", "preparation_observation", "anticipation", "asr_hypothesis")) return true
        if (type !in setOf("partial", "preparation_observation", "anticipation", "asr_hypothesis")) {
            lastState = type
            val proof = snapshot() + mapOf("event" to type, "snapshotKind" to "event", "timestamp" to System.currentTimeMillis()) +
                fields.filterKeys { it in setOf("keyword", "error", "reason", "asrMs", "utteranceId") }
            com.mentra.bluetoothsdk.Bridge.getContext().getSharedPreferences("aios_d21_voice", Context.MODE_PRIVATE).edit()
                .putString("snapshot", JSONObject(proof).toString()).apply()
            android.util.Log.i("AIOS_D21_VOICE", JSONObject(proof).toString())
        }
        // Logging/persistence can yield. Recheck after them so cancelled native
        // work cannot enqueue a transcript in the next voice session.
        if (!valid()) return false
        val eventSink = sink ?: return false
        val payload = mapOf("type" to type, "generation" to eventGeneration, "timestamp" to System.currentTimeMillis()) + fields
        eventSink(if (utteranceEvent) D21AudioOrigin.attach(payload, audioOrigin) else payload)
        return true
    }

    /** Refresh counters with route diagnostics without emitting synthetic voice/lifecycle events. */
    fun recordHealth(reason: String) {
        runCatching {
            val proof = snapshot() + mapOf("event" to "health", "snapshotKind" to "health",
                "reason" to reason, "timestamp" to System.currentTimeMillis())
            com.mentra.bluetoothsdk.Bridge.getContext().getSharedPreferences("aios_d21_voice", Context.MODE_PRIVATE).edit()
                .putString("snapshot", JSONObject(proof).toString()).apply()
        }
    }

    private fun installKws(context: Context): File {
        val root = File(context.filesDir, "aios_kws")
        root.mkdirs()
        val manifest = JSONObject(context.assets.open("aios-kws/manifest.json").bufferedReader().use { it.readText() })
        check(manifest.getJSONArray("keywords").toString() == org.json.JSONArray(D21WakeWords.keywords).toString()) { "KWS_KEYWORD_MANIFEST_INVALID" }
        val entries = manifest.getJSONArray("files")
        fun digest(file: File): String {
            val hash = MessageDigest.getInstance("SHA-256")
            file.inputStream().buffered().use { stream ->
                val buffer = ByteArray(65536)
                while (true) { val n = stream.read(buffer); if (n < 0) break; hash.update(buffer, 0, n) }
            }
            return hash.digest().joinToString("") { "%02x".format(it) }
        }
        for (i in 0 until entries.length()) {
            val entry = entries.getJSONObject(i)
            val path = entry.getString("path")
            check(path in setOf("encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt", "keywords.txt")) { "KWS_ASSET_PATH_INVALID" }
            val target = File(root, path)
            if (target.isFile && digest(target) == entry.getString("sha256")) continue
            val temp = File(root, "$path.pending")
            try {
                context.assets.open("aios-kws/$path").use { input -> temp.outputStream().use { input.copyTo(it) } }
                check(digest(temp) == entry.getString("sha256")) { "KWS_ASSET_DIGEST_MISMATCH" }
                check(temp.renameTo(target)) { "KWS_ASSET_INSTALL_FAILED" }
            } finally { temp.delete() }
        }
        return root
    }

    @Synchronized fun start(context: Context, eventSink: (Map<String, Any>) -> Unit): Map<String, Any> {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        if (running) return snapshot()
        if (worker != null) stop()
        check(SelectedBluetoothAudio.enabled) { "GLASSES_MICROPHONE_REQUIRED" }
        val kwsDir = installKws(context)
        val sttDir = File(context.filesDir, "stt_models/zh")
        fun model(dir: File) = OnlineModelConfig(transducer = OnlineTransducerModelConfig(
            encoder = File(dir, "encoder.onnx").absolutePath,
            decoder = File(dir, "decoder.onnx").absolutePath,
            joiner = File(dir, "joiner.onnx").absolutePath,
        ), tokens = File(dir, "tokens.txt").absolutePath, numThreads = 1, modelType = "zipformer2")
        try {
            this.kwsDir = kwsDir
            kwsModelConfig = model(kwsDir)
            spotter = createSpotter(context, kwsDir, kwsModelConfig!!)
            kwsStream = createKwsStream(spotter!!)
            asr = OnlineRecognizer(null, OnlineRecognizerConfig(modelConfig = model(sttDir), enableEndpoint = true))
            asrStream = asr!!.createStream("")
            vad = Vad.builder().setContext(context).setSampleRate(SampleRate.SAMPLE_RATE_16K)
                .setFrameSize(FrameSize.FRAME_SIZE_512).setMode(Mode.NORMAL)
                .setSpeechDurationMs(32).setSilenceDurationMs(32).build()
            processedAudioOrigin = null; utteranceAudioOrigin = null
            pcmChunks = 0; processedPcmChunks = 0; kwsPcmChunks = 0
            lastAcceptedPcmMonotonicMs = 0; lastProcessedPcmMonotonicMs = 0
            playbackPcmChunks = 0; wakes = 0; finals = 0; interruptions = 0
            local.aios.glass.AiosRuntimeControl.requireRunning()
            epoch++; running = true; paused = false; playback = false; continuousUntil = 0; echo.reset()
            resetRequested = false; sink = eventSink; lastPcmAt = SystemClock.elapsedRealtime()
            worker = Thread({ loop() }, "D21LocalKwsAsr").apply { isDaemon = true; start() }
            emit("ready", mapOf("keywords" to D21WakeWords.keywords, "names" to nameKeywords.toList(), "model" to "sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20"))
            return snapshot()
        } catch (error: Throwable) {
            stop()
            throw error
        }
    }

    fun snapshot(): Map<String, Any> = mapOf("running" to running, "paused" to paused, "generation" to epoch,
        "pid" to android.os.Process.myPid(), "sampledMonotonicMs" to SystemClock.elapsedRealtime(),
        "workerAlive" to (worker?.isAlive == true), "queuedPcmChunks" to queue.size,
        "kws" to "sherpa_zh_en_3m", "asr" to "sherpa_wenetspeech", "tts" to "server_pcm", "ttsLocation" to "server", "vad" to "silero_512",
        "duplex" to if (SelectedBluetoothAudio.aecEnabled) "aec_enabled_unverified" else "half_duplex",
        "fullDuplexVerified" to false, "preRollMs" to VAD_PRE_ROLL_MS, "wakePreRollMs" to WAKE_PRE_ROLL_MS, "state" to lastState,
        "semanticEndpoint" to turnSense.enabled(), "anticipationEnabled" to anticipation.enabled(),
        "shadowHypothesesEnabled" to shadowHypothesesEnabled, "shadowWorkerAlive" to (shadow?.worker?.isAlive == true),
        "shadowResultPending" to synchronized(shadowLock) { shadowReply != null },
        "shadowResourcesRetiring" to (shadowResourceRetirement?.isAlive == true),
        "anticipation" to (anticipation.snapshot() + mapOf("turnActive" to (anticipationTurn != null),
            "lastStopReason" to anticipationStopReason, "cancelledTurns" to anticipationCancels.get(),
            "hintsReceived" to anticipationHints.get(), "hintsEmitted" to anticipationEmitted.get(),
            "revisionRejected" to anticipationRevisionRejected.get(), "staleRejected" to anticipationStaleRejected.get(),
            "caughtUpDeferred" to anticipationCaughtUpRejected.get(), "queuedChunksConsumed" to anticipationQueuedChunks.get())),
        "pcmChunks" to pcmChunks, "playbackPcmChunks" to playbackPcmChunks,
        "processedPcmChunks" to processedPcmChunks, "kwsPcmChunks" to kwsPcmChunks,
        "lastAcceptedPcmMonotonicMs" to lastAcceptedPcmMonotonicMs,
        "lastProcessedPcmMonotonicMs" to lastProcessedPcmMonotonicMs,
        "wakes" to wakes, "finals" to finals, "interruptions" to interruptions,
        "kwsBoost" to currentKwsTuning().boost, "kwsThreshold" to currentKwsTuning().threshold,
        "kwsTuningApplied" to (appliedKwsTuning == currentKwsTuning()),
        "kwsDebugCapture" to D21KwsDebugCapture.active) + SelectedBluetoothAudio.scoDiagnostics()

    /**
     * Only SelectedBluetoothAudio calls this: glasses PCM after AudioRecord.routedDevice was
     * verified, or its explicit phone-mic fallback (route=phone_mic_fallback in snapshot()).
     */
    fun acceptVerifiedGlassesPcm(pcm: ByteArray, readCompletedMonotonicMs: Long = SystemClock.elapsedRealtime(), audioOrigin: D21AudioOrigin? = null) {
        if (local.aios.glass.AiosRuntimeControl.isPaused() || !running || paused || pcm.isEmpty() || pcm.size > 32000 || pcm.size % 2 != 0) return
        lastPcmAt = SystemClock.elapsedRealtime()
        lastAcceptedPcmMonotonicMs = lastPcmAt
        pcmChunks++; if (playback) playbackPcmChunks++
        if (!queue.offer(PcmChunk(pcm.copyOf(), readCompletedMonotonicMs, SystemClock.elapsedRealtime(), audioOrigin))) {
            resetRequested = true
            cancelEndpoint()
            cancelAnticipation()
            cancelShadow()
            queue.clear()
            emit("error", mapOf("error" to "VOICE_PCM_BACKPRESSURE_RESET"))
        }
    }

    fun pause(value: Boolean) {
        paused = value || local.aios.glass.AiosRuntimeControl.isPaused()
        resetRequested = true
        cancelEndpoint()
        cancelAnticipation()
        cancelShadow()
        cancelCloudAsr()
        queue.clear()
        if (value) D21VoicePlayback.cancel()
        emit(if (value) "paused" else "resuming", mapOf("reason" to if (value) "capture_unavailable" else "awaiting_verified_glasses_route"))
    }

    fun setPlayback(value: Boolean) {
        playback = value
        if (!value) {
            echo.ended()
            listenAfter = SystemClock.elapsedRealtime() + if (SelectedBluetoothAudio.aecEnabled) 0 else 350
            // Every path that ends a reply (complete, cancel, failure) lands here, so the
            // follow-up window always starts from the end of playback.
            outputRequestedAt = 0
            continuousUntil = listenAfter + followupWindowMs
        }
    }

    /**
     * A 「助手音色」 sample is playing on the glasses speaker. The microphone hears it, so its
     * PCM never reaches wake / VAD / ASR (not even with AEC, unlike a reply: a sample is never
     * barged into), and it opens no follow-up window — it was not a reply.
     */
    fun setSampleOutput(value: Boolean) {
        sampleOutput = value
        continuousUntil = 0
        if (!value) listenAfter = maxOf(listenAfter, SystemClock.elapsedRealtime() + 350)
    }

    /** What replies just said, so their echo on the glasses microphone never counts as barge-in. */
    private val echo = D21EchoMemory { SystemClock.elapsedRealtime() }

    /** A reply's speech request started; until its first PCM, treat it as playing for barge-in. */
    fun markOutputRequested(text: String = "") { outputRequestedAt = SystemClock.elapsedRealtime(); echo.spoke(text) }

    private fun playbackActive(now: Long = SystemClock.elapsedRealtime()) =
        D21BargeInGate.outputGuarded(playback, outputRequestedAt, now)

    fun cancelUtterance() { resetRequested = true; cancelEndpoint(); cancelAnticipation(); cancelShadow(); cancelCloudAsr(); queue.clear() }

    /** Text the user said to the assistant: the wake phrase (and, after a KWS onset, any sound before it) removed. */
    private fun wakeStripped(text: String): String =
        if (onsetWakeKeyword.isNotEmpty()) D21WakeWords.stripOnsetWake(text, onsetWakeKeyword) else D21WakeWords.stripPrefix(text)

    /** The newest [limit] samples of the pre-roll, oldest first (worker thread). */
    private fun preRollTail(limit: Int): List<FloatArray> {
        var skip = preRollSamples - limit
        val out = ArrayList<FloatArray>(preRoll.size)
        for (chunk in preRoll) {
            when {
                skip >= chunk.size -> skip -= chunk.size
                skip > 0 -> { out.add(chunk.copyOfRange(skip, chunk.size)); skip = 0 }
                else -> out.add(chunk)
            }
        }
        return out
    }

    private fun reset() {
        cancelCloudAsr()
        cancelEndpoint(); cancelAnticipation(); cancelShadow(); endpointAudioSize = 0; endpointAudioWrite = 0
        utterance?.let { if (!tentative) emit("abandoned", mapOf("utteranceId" to it)) }
        utteranceAudioOrigin = null
        tentative = false; wakeState.reset(); onsetWakeKeyword = ""
        utterance = null; partial = ""; voicedMs = 0; utteranceVoicedMs = 0
        endpoint.reset(); lastSpeechReadCompletedMs = 0; utteranceDecodeMs = 0
        vadFill = 0; vadSpeech = false; vadKnown = false
        firstVadSpeechMonotonicMs = 0; firstVadSpeechPcmReadCompletedMonotonicMs = 0
        preRoll.clear(); preRollSamples = 0; continuousUntil = 0
        asr?.let { recognizer -> asrStream?.let { recognizer.reset(it) } }
        spotter?.let { detector -> kwsStream?.let { detector.reset(it) } }
    }

    private val wakeState = D21UtteranceWake()

    private fun emitUtteranceStart(keyword: String): Boolean =
        emit("utterance_start", mapOf("utteranceId" to utterance!!) + D21UtteranceWake.fields(keyword) +
            mapOf("startedAtMs" to tentativeStartedAtWallMs) + speechLevel())

    /** RMS of the voiced samples so far, in dBFS (absent before any voiced sample). */
    private fun speechLevel(): Map<String, Any> =
        if (speechSamples == 0) emptyMap()
        else mapOf("speechDbfs" to Math.round(100 * 10 * Math.log10((speechSumSq / speechSamples).coerceAtLeast(1e-12))) / 100.0)

    /**
     * Worker thread only: KWS heard a wake word inside an utterance VAD opened without one.
     * The ASR stream is kept (the Hub strips a leading wake word from the full text).
     */
    private fun upgradeUtteranceWake(keyword: String) {
        val id = utterance!!
        wakes++
        if (playbackActive()) {
            // Same as a wake at onset: a wake word stops the reply.
            D21VoicePlayback.cancel(tentativeTiming + mapOf("interruptDecisionMonotonicMs" to SystemClock.elapsedRealtime()))
            interruptions++; emit("interrupted", mapOf("utteranceId" to id))
            D21VoiceDiagnostics.record("barge_in_accepted", mapOf("generation" to epoch, "utteranceId" to id, "reason" to "wake"))
        }
        D21VoiceDiagnostics.record("utterance_wake", mapOf("generation" to epoch, "utteranceId" to id,
            "wakeKind" to D21UtteranceWake.wakeKind(keyword)))
        emit("utterance_wake", mapOf("utteranceId" to id) + D21UtteranceWake.fields(keyword))
    }

    /** Worker thread only: promote a tentative utterance to a real turn, stopping a reply if one is playing. */
    private fun acceptTentative(reason: String, guarded: Boolean): Boolean {
        val id = utterance!!
        if (guarded) {
            D21VoicePlayback.cancel(tentativeTiming + mapOf("interruptDecisionMonotonicMs" to SystemClock.elapsedRealtime()))
            interruptions++; emit("interrupted", mapOf("utteranceId" to id))
        }
        if (guarded || tentativeDuringPlayback) D21VoiceDiagnostics.record("barge_in_accepted", mapOf("generation" to epoch,
            "utteranceId" to id, "reason" to reason, "voicedMs" to (tentativeOnsetVoicedMs + utteranceVoicedMs)))
        val keyword = wakeState.accept()
        if (keyword.isNotEmpty()) wakes++
        tentative = false
        val accepted = emitUtteranceStart(keyword)
        if (accepted) startAcceptedCloudAsr()
        return accepted
    }

    private fun loop() {
        val captureGeneration = epoch
        fun current() = running && !paused && !resetRequested && epoch == captureGeneration
        try {
            while (running && epoch == captureGeneration) {
                if (resetRequested) { cancelCloudAsr(); resetRequested = false; reset() }
                if (appliedKwsTuningRevision != kwsTuningRevision && utterance == null) {
                    val dir = kwsDir; val config = kwsModelConfig
                    if (dir != null && config != null) {
                        kwsStream?.release(); kwsStream = null; spotter?.release(); spotter = null
                        spotter = createSpotter(com.mentra.bluetoothsdk.Bridge.getContext(), dir, config)
                        kwsStream = createKwsStream(spotter!!)
                        D21KwsDebugCapture.onVoiceEvent("kws_tuned", mapOf("reason" to "boost=${appliedKwsTuning?.boost} threshold=${appliedKwsTuning?.threshold}"))
                        recordHealth("kws_tuned")
                    }
                }
                if (appliedWakeNamesRevision != wakeNamesRevision && utterance == null) {
                    spotter?.let { detector -> kwsStream?.release(); kwsStream = createKwsStream(detector) }
                }
                val chunk = queue.poll(100, TimeUnit.MILLISECONDS)
                if (chunk == null) {
                    if (!paused && SystemClock.elapsedRealtime() - lastPcmAt > 2500) {
                        reset(); lastPcmAt = SystemClock.elapsedRealtime()
                        emit("route_wait", mapOf("reason" to "verified_glasses_pcm_unavailable"))
                    }
                    continue
                }
                if (paused) continue
                if (chunk.audioOrigin != processedAudioOrigin) {
                    // Never concatenate two SCO attempts (or X3 and Meta) into one utterance.
                    // reset clears ASR/KWS/pre-roll/endpoint/shadow. Silero's recurrent state
                    // has no public reset, so replace it only on a real post-start source transition.
                    reset()
                    speechSumSq = 0.0; speechSamples = 0
                    if (processedPcmChunks > 0) {
                        vad?.close()
                        vad = Vad.builder().setContext(com.mentra.bluetoothsdk.Bridge.getContext()).setSampleRate(SampleRate.SAMPLE_RATE_16K)
                            .setFrameSize(FrameSize.FRAME_SIZE_512).setMode(Mode.NORMAL)
                            .setSpeechDurationMs(32).setSilenceDurationMs(32).build()
                    }
                    processedAudioOrigin = chunk.audioOrigin
                }
                val data = chunk.bytes
                val now = SystemClock.elapsedRealtime()
                if ((playback && !SelectedBluetoothAudio.aecEnabled) || sampleOutput || now < listenAfter) {
                    D21KwsDebugCapture.onChunk(data, kwsFed = false)
                    if (utterance != null) reset()
                    continue
                }
                val samples = FloatArray(data.size / 2) { index ->
                    ((data[index * 2].toInt() and 255) or (data[index * 2 + 1].toInt() shl 8)).toShort() / 32768f
                }
                val wasAwake = utterance != null
                D21KwsDebugCapture.onChunk(data, kwsFed = !wasAwake || wakeState.listening())
                val vadStates = if (wasAwake && anticipationTurn != null) ByteArray(samples.size) else null
                processedPcmChunks++; lastProcessedPcmMonotonicMs = SystemClock.elapsedRealtime()
                // Arbitrary 20 ms capture chunks are accumulated into Silero's exact 512-sample frames.
                for ((index, sample) in samples.withIndex()) {
                    vadFrame[vadFill++] = sample
                    if (vadFill == 512) {
                        vadSpeech = vad!!.isSpeech(vadFrame); vadFill = 0; vadKnown = true
                    }
                    vadStates?.set(index, if (!vadKnown) (-1).toByte() else if (vadSpeech) 1.toByte() else 0.toByte())
                }
                val isSpeech = vadSpeech
                if (utterance == null && !isSpeech) { speechSumSq = 0.0; speechSamples = 0 }
                if (isSpeech) { for (sample in samples) speechSumSq += sample * sample; speechSamples += samples.size }
                if (isSpeech) cancelEndpoint()
                if (isSpeech) lastSpeechReadCompletedMs = chunk.readCompletedMonotonicMs
                if (isSpeech && voicedMs == 0) {
                    firstVadSpeechMonotonicMs = SystemClock.elapsedRealtime()
                    firstVadSpeechPcmReadCompletedMonotonicMs = chunk.readCompletedMonotonicMs
                } else if (!isSpeech) {
                    firstVadSpeechMonotonicMs = 0; firstVadSpeechPcmReadCompletedMonotonicMs = 0
                }
                voicedMs = if (isSpeech) voicedMs + samples.size * 1000 / 16000 else 0
                if (utterance == null) {
                    preRoll.addLast(samples); preRollSamples += samples.size
                    while (preRollSamples > WAKE_PRE_ROLL_SAMPLES && preRoll.size > 1) preRollSamples -= preRoll.removeFirst().size
                    val detector = spotter!!; val stream = kwsStream!!
                    stream.acceptWaveform(samples, 16000)
                    kwsPcmChunks++
                    var keyword = ""
                    while (detector.isReady(stream)) {
                        detector.decode(stream)
                        val decoded = detector.getResult(stream)
                        val result = decoded.keyword
                        if (D21KwsDebugCapture.active) D21KwsDebugCapture.onKwsDecode(result, decoded.tokens)
                        if (result in D21WakeWords.keywords || result in nameKeywords) { keyword = result; detector.reset(stream); break }
                    }
                    if (!current()) continue
                    val guarded = playbackActive(now)
                    if (keyword.isNotEmpty() || ((now < continuousUntil || guarded) && voicedMs >= 100)) {
                        val onsetCloudTicket = cloudAsr.configurationTicket()
                        val nextUtterance = "voice_${epoch}_${serial + 1}"
                        utteranceAudioOrigin = chunk.audioOrigin
                        val timing = mapOf("generation" to epoch, "utteranceId" to nextUtterance,
                            "pcmReadCompletedMonotonicMs" to chunk.readCompletedMonotonicMs,
                            "pcmEnqueuedMonotonicMs" to chunk.enqueuedMonotonicMs,
                            "pcmDequeuedMonotonicMs" to now,
                            "speechOnsetBasis" to "first_vad_positive_chunk_read_completion") +
                            (if (firstVadSpeechMonotonicMs > 0) mapOf("firstVadSpeechMonotonicMs" to firstVadSpeechMonotonicMs,
                                "firstVadSpeechPcmReadCompletedMonotonicMs" to firstVadSpeechPcmReadCompletedMonotonicMs) else emptyMap())
                        // Only a wake word stops a reply at onset; anything else stays tentative.
                        tentative = keyword.isEmpty()
                        wakeState.begin(keyword, tentative)
                        onsetWakeKeyword = keyword
                        tentativeDuringPlayback = guarded
                        tentativeOnsetVoicedMs = voicedMs
                        tentativeTiming = timing
                        tentativeStartedAtWallMs = System.currentTimeMillis()
                        if (!tentative && guarded) {
                            D21VoicePlayback.cancel(timing + mapOf("interruptDecisionMonotonicMs" to SystemClock.elapsedRealtime()))
                            interruptions++; emit("interrupted", mapOf("utteranceId" to nextUtterance))
                            D21VoiceDiagnostics.record("barge_in_accepted", timing + mapOf("reason" to "wake"))
                        }
                        if (keyword.isNotEmpty()) wakes++
                        utterance = "voice_${epoch}_${++serial}"; startedAt = now
                        endpoint.begin()
                        preparationText = PreparationText("", 0, "")
                        shadowSpeechGeneration = 0
                        lastObservationMs = -100; lastObservationSpeaking = false
                        synchronized(anticipationReplies) {
                            anticipationTurn = if (anticipation.enabled()) AnticipationTurn(
                                "${utterance}:${UUID.randomUUID()}", anticipation.cancellationTicket()) else null
                        }
                        anticipationStopReason = if (anticipationTurn == null) "disabled_at_wake" else "active"
                        endpointAudioSize = 0; endpointAudioWrite = 0
                        utteranceDecodeMs = 0
                        D21VoiceDiagnostics.record("utterance_start", timing + mapOf("tentative" to tentative, "duringPlayback" to guarded))
                        utteranceVoicedMs = 0; partial = ""
                        if (!tentative && !emitUtteranceStart(keyword)) continue
                        asr!!.reset(asrStream!!)
                        cancelShadow()
                        val shadowSeed = if (shadowHypothesesEnabled) ByteArrayOutputStream() else null
                        cloudTurnTicket = onsetCloudTicket
                        cloudTurnId = if (cloudAsr.enabled()) utterance else null
                        cloudSeed = if (cloudTurnId != null) ByteArrayOutputStream() else null
                        for (chunk in preRollTail(if (keyword.isNotEmpty()) WAKE_PRE_ROLL_SAMPLES else VAD_PRE_ROLL_SAMPLES)) {
                            asrStream!!.acceptWaveform(chunk, 16000)
                            val pcm = ByteArray(chunk.size * 2)
                            for (i in chunk.indices) {
                                val value = (chunk[i] * 32768f).toInt().coerceIn(-32768, 32767)
                                pcm[i * 2] = value.toByte(); pcm[i * 2 + 1] = (value shr 8).toByte()
                            }
                            appendEndpointAudio(pcm)
                            appendCloudPcm(pcm)
                            shadowSeed?.write(pcm)
                        }
                        preRoll.clear(); preRollSamples = 0
                        startAcceptedCloudAsr()
                        if (shadowSeed != null) beginShadow(shadowSeed.toByteArray(), chunk.readCompletedMonotonicMs, captureGeneration, nextUtterance)
                    }
                } else {
                    appendEndpointAudio(data)
                    appendCloudPcm(data)
                    asrStream!!.acceptWaveform(samples, 16000)
                    if (isSpeech) utteranceVoicedMs += samples.size * 1000 / 16000
                    if (wakeState.listening()) {
                        // Keep listening for a wake word: VAD may open the utterance (tentative or an
                        // accepted follow-up) before KWS fires. Once one is known, KWS is not fed.
                        val detector = spotter!!; val stream = kwsStream!!
                        stream.acceptWaveform(samples, 16000)
                        kwsPcmChunks++
                        var hit = ""
                        while (detector.isReady(stream)) {
                            detector.decode(stream)
                            val decoded = detector.getResult(stream)
                            val result = decoded.keyword
                            if (D21KwsDebugCapture.active) D21KwsDebugCapture.onKwsDecode(result, decoded.tokens)
                            if (result in D21WakeWords.keywords || result in nameKeywords) { hit = result; detector.reset(stream); break }
                        }
                        if (wakeState.onKeyword(hit) == D21UtteranceWake.Hit.UPGRADED && current()) upgradeUtteranceWake(hit)
                    }
                }
                if (utterance != null) {
                    // Preserve the existing held VAD result for each PCM chunk.
                    // Only change the clock: worker stalls are not user silence.
                    endpoint.onChunk(isSpeech, samples.size)
                    val recognizer = asr!!; val stream = asrStream!!
                    val decodeStarted = SystemClock.elapsedRealtime()
                    while (recognizer.isReady(stream)) recognizer.decode(stream)
                    val decodeFinished = SystemClock.elapsedRealtime()
                    utteranceDecodeMs += decodeFinished - decodeStarted
                    // Native decoding cannot be interrupted reliably. A pause/cancel
                    // during it must not publish a late partial or final afterwards.
                    // Acquire admission before the lifecycle check: cancellation
                    // after that check then makes the ticket stale under the IO lock.
                    val endpointTicket = turnSense.cancellationTicket()
                    if (!current()) continue
                    val text = recognizer.getResult(stream).text.trim()
                    if (tentative) {
                        val guarded = playbackActive()
                        if (guarded) tentativeDuringPlayback = true
                        val reason = D21BargeInGate.accept(wakeState.pending.isNotEmpty(), guarded,
                            D21WakeWords.stripPrefix(text), tentativeOnsetVoicedMs + utteranceVoicedMs,
                            recentSpoken = if (guarded) echo.recentText() else "")
                        if (reason != null && !acceptTentative(reason, guarded)) continue
                    }
                    val previousText = preparationText
                    val spoken = wakeStripped(text)
                    val preparationChanged = updatePreparationText(spoken)
                    if (!tentative && text.isNotEmpty() && text != partial) {
                        partial = text; emit("partial", mapOf("utteranceId" to utterance!!, "text" to text,
                            "revision" to preparationText.revision, "audioTimeMs" to endpoint.snapshot().durationMs,
                            "nativeMonotonicMs" to SystemClock.elapsedRealtime(),
                            "sourceCutMonotonicMs" to chunk.readCompletedMonotonicMs))
                    }
                    if (!current()) continue
                    processAnticipation(chunk, vadStates, previousText, isSpeech, preparationChanged, wasAwake)
                    processShadow(chunk, isSpeech, wasAwake)
                    val reply = endpointReply.getAndSet(null)
                    if (reply != null && reply.epoch == captureGeneration && reply.utteranceId == utterance) {
                        endpoint.acceptCandidate(reply.candidate, reply.result?.complete == true)
                    }
                    val recognizerEndpoint = recognizer.isEndpoint(stream)
                    // Only the wake phrase so far (「你好可乐，」 then a breath): wait longer for the request
                    // instead of closing the turn after the wake word and clipping the start of the next one.
                    val wakeOnly = onsetWakeKeyword.isNotEmpty() && spoken.isEmpty()
                    if (!wakeOnly && !recognizerEndpoint && queue.isEmpty() && turnSense.available()) {
                        val candidate = endpoint.candidate()
                        if (candidate != null) {
                            val id = utterance!!
                            turnSense.submit("${id}:$candidate", endpointPcm(), endpointTicket) { result ->
                                endpointReply.set(EndpointReply(captureGeneration, id, candidate, result))
                            }
                        }
                    }
                    val reason = endpoint.decision(recognizerEndpoint, caughtUp = queue.isEmpty(), holdForWakeOnly = wakeOnly)
                    if (reason != null) {
                        cancelEndpoint()
                        cancelAnticipation("final")
                        cancelShadow()
                        val decisionAt = SystemClock.elapsedRealtime()
                        val endpointState = endpoint.snapshot()
                        // This is 320ms of zero samples, not a 320ms sleep. Keep
                        // the existing padding: removing it changes later turns
                        // when Sherpa reuses its feature stream after reset().
                        val tailStarted = SystemClock.elapsedRealtime()
                        stream.acceptWaveform(FloatArray(5120), 16000)
                        while (recognizer.isReady(stream)) recognizer.decode(stream)
                        val tailFinished = SystemClock.elapsedRealtime()
                        if (!current()) continue
                        val final = wakeStripped(recognizer.getResult(stream).text)
                        if (tentative) {
                            // The tail decode can still produce the first text: give the gate one last look.
                            val guarded = playbackActive()
                            if (guarded) tentativeDuringPlayback = true
                            val accepted = D21BargeInGate.accept(wakeState.pending.isNotEmpty(), guarded, final,
                                tentativeOnsetVoicedMs + utteranceVoicedMs,
                                recentSpoken = if (guarded) echo.recentText() else "", final = true)
                            if (accepted != null && !acceptTentative(accepted, guarded)) continue
                        }
                        if (tentative) {
                            // Never accepted: drop silently, keep the reply playing and do not extend the follow-up window.
                            D21VoiceDiagnostics.record(if (tentativeDuringPlayback) "barge_in_ignored" else "followup_ignored",
                                mapOf("generation" to captureGeneration, "utteranceId" to utterance!!,
                                    "reason" to D21BargeInGate.ignoredReason(final, echo.recentText()),
                                    "voicedMs" to (tentativeOnsetVoicedMs + utteranceVoicedMs),
                                    "processedUtteranceAudioMs" to endpointState.durationMs))
                            utterance?.let { cloudAsr.cancel(it) }; cloudSeed = null; cloudTurnId = null
                            tentative = false; wakeState.reset(); onsetWakeKeyword = ""
                            utterance = null; partial = ""; voicedMs = 0
                            endpoint.reset()
                            endpointAudioSize = 0; endpointAudioWrite = 0
                            recognizer.reset(stream); spotter!!.reset(kwsStream!!)
                            continue
                        }
                        updatePreparationText(final)
                        val finalizedAt = SystemClock.elapsedRealtime()
                        val diagnosticOnset = (tentativeTiming["pcmReadCompletedMonotonicMs"] as? Number)?.toLong() ?: Long.MAX_VALUE
                        val diagnosticLastSpeech = lastSpeechReadCompletedMs.takeIf { it > 0 && it >= diagnosticOnset } ?: 0L
                        val finalTiming = mapOf(
                            "generation" to captureGeneration, "utteranceId" to utterance!!,
                            "endpointReason" to reason.wireValue,
                            "speechEndBasis" to "last_vad_positive_chunk_read_completion",
                            "processedUtteranceAudioMs" to endpointState.durationMs,
                            "processedSilenceAudioMs" to endpointState.silenceMs,
                            "lastSpeechChunkReadCompletedMonotonicMs" to diagnosticLastSpeech,
                            "endpointDecisionMonotonicMs" to decisionAt,
                            "tailDecodeStartedMonotonicMs" to tailStarted,
                            "tailDecodeFinishedMonotonicMs" to tailFinished,
                            "finalReadyMonotonicMs" to finalizedAt,
                            "tailDecodeElapsedMs" to (tailFinished - tailStarted),
                            "utteranceDecodeElapsedMs" to utteranceDecodeMs,
                            "currentPcmQueueWaitMs" to (now - chunk.enqueuedMonotonicMs).coerceAtLeast(0),
                            "queuedPcmChunksAtFinal" to queue.size,
                            "hasText" to final.isNotBlank(),
                            "latencyScope" to "local_processing_not_acoustic_end_to_end",
                        )
                        if (!current()) continue
                        val finalId = utterance!!
                        val finalKeyword = onsetWakeKeyword
                        val finalCloudGeneration = cloudGeneration.get()
                        val finalAudioOrigin = utteranceAudioOrigin
                        val finalStartedAt = startedAt
                        val finalFields = mapOf("utteranceId" to finalId, "revision" to preparationText.revision,
                            "audioTimeMs" to endpointState.durationMs,
                            "sourceCutMonotonicMs" to chunk.readCompletedMonotonicMs,
                            "nativePid" to android.os.Process.myPid(), "nativeClockGeneration" to 0,
                            "nativeGeneration" to captureGeneration,
                            "lastSpeechChunkReadCompletedMonotonicMs" to diagnosticLastSpeech,
                            "endpointDecisionMonotonicMs" to decisionAt,
                            "speechEndBasis" to "last_vad_positive_chunk_read_completion") + speechLevel()
                        cloudAsr.finish(finalId, final, finalizedAt, { text ->
                            if (finalKeyword.isNotEmpty()) D21WakeWords.stripOnsetWake(text, finalKeyword)
                            else D21WakeWords.stripPrefix(text)
                        }) { choice ->
                            if (isActiveGeneration(captureGeneration) && !resetRequested && cloudGeneration.get() == finalCloudGeneration) {
                                val at = SystemClock.elapsedRealtime()
                                if (emit("final", finalFields + mapOf("text" to choice.text, "asrMs" to (at-finalStartedAt),
                                        "nativeMonotonicMs" to at, "asrSource" to choice.source, "cloudWaitMs" to choice.waitMs), finalAudioOrigin))
                                    D21VoiceDiagnostics.record("utterance_final_timing", finalTiming + mapOf(
                                        "localFinalReadyMonotonicMs" to finalizedAt, "finalReadyMonotonicMs" to at,
                                        "finalDispatchedMonotonicMs" to SystemClock.elapsedRealtime(),
                                        "asrSource" to choice.source, "cloudWaitMs" to choice.waitMs))
                            }
                        }
                        cloudTurnId = null; cloudSeed = null
                        finals++
                        utterance = null; wakeState.reset(); onsetWakeKeyword = ""; partial = ""; voicedMs = 0; continuousUntil = finalizedAt + followupWindowMs
                        speechSumSq = 0.0; speechSamples = 0
                        endpoint.reset()
                        endpointAudioSize = 0; endpointAudioWrite = 0
                        recognizer.reset(stream); spotter!!.reset(kwsStream!!)
                        // Persist detailed diagnostics after dispatch, outside the
                        // critical final-text path. Never record the transcript.
                    }
                }
            }
        } catch (_: InterruptedException) {
            // Shutdown owns release after the worker exits.
        } catch (error: Throwable) {
            cancelCloudAsr()
            cancelEndpoint()
            cancelAnticipation()
            cancelShadow()
            emit("error", mapOf("error" to (error.message ?: error.javaClass.simpleName)))
            running = false
            recordHealth("worker_failed")
        }
    }

    @Synchronized fun stop() {
        running = false; epoch++
        cancelCloudAsr()
        cancelEndpoint()
        cancelAnticipation()
        cancelShadow()
        queue.clear(); sink = null
        worker?.interrupt(); worker?.join(); worker = null
        cancelShadow() // Collect any optional work admitted before the worker observed stop.
        // Shared weights outlive JNI, without making start/stop wait for optional
        // shadow work. A still-retiring mirror prevents another mirror starting.
        val retiring = synchronized(shadowLock) { retiredShadows.toList() }
        synchronized(shadowLock) { retiredShadows.clear() }
        kwsStream?.release(); kwsStream = null; spotter?.release(); spotter = null; appliedKwsTuning = null
        asrStream?.release(); asrStream = null
        val recognizer = asr; asr = null
        if (retiring.any { it.worker.isAlive }) {
            shadowResourceRetirement = Thread({
                retiring.forEach { it.join() }
                recognizer?.release()
            }, "D21ShadowRelease").apply { isDaemon = true; start() }
        } else recognizer?.release()
        vad?.close(); vad = null; vadFill = 0; vadSpeech = false; vadKnown = false
        utterance = null; preRoll.clear(); preRollSamples = 0
        endpoint.reset(); lastSpeechReadCompletedMs = 0; utteranceDecodeMs = 0
        endpointAudioSize = 0; endpointAudioWrite = 0
        D21VoicePlayback.cancel()
        lastState = "off"
        recordHealth("stopped")
    }
}
