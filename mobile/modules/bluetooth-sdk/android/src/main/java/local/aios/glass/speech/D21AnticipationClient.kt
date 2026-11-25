package local.aios.glass.speech

import android.util.Base64
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/** Optional audio-only forecast. One request may be in flight; capture never waits for it. */
internal class D21AnticipationClient {
    data class Hint(val id: String, val score: Double, val leaseMs: Long)
    data class Result(val status: String, val hint: Hint?)
    private data class Config(val url: String, val credential: String)
    private val lock = Any()
    private var config: Config? = null
    private var generation = 0L
    private var busy = false
    private var activeTurn: String? = null
    private var call: Call? = null
    private data class Packet(val turnId: String, val sequence: Long, val audioEndMs: Long,
        val pcm16: ByteArray, val speechFrames: List<Boolean>, val sourceCutMonotonicMs: Long,
        val result: (Result?) -> Unit)
    private var pending: Packet? = null
    private var workerTicket = -1L
    private var nextSequence = 0L
    private var accepted = 0L
    private var queued = 0L
    private var refused = 0L
    private var stale = 0L
    private var responses = 0L
    private var failures = 0L
    private var timeouts = 0L
    private val executor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "D21AnticipationHttp").apply { isDaemon = true }
    }
    // Cleanup is best effort and bounded even during rapid route/config changes.
    private val cleanup = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue<Runnable>(1), { task -> Thread(task, "D21AnticipationCancel").apply { isDaemon = true } },
        ThreadPoolExecutor.DiscardOldestPolicy())
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).connectTimeout(400, TimeUnit.MILLISECONDS)
        .readTimeout(600, TimeUnit.MILLISECONDS).writeTimeout(600, TimeUnit.MILLISECONDS)
        .callTimeout(600, TimeUnit.MILLISECONDS).build()

    fun configure(gatewayUrl: String?, deviceCredential: String?, enabled: Boolean) {
        val next = if (enabled) {
            require(!gatewayUrl.isNullOrBlank() && !deviceCredential.isNullOrBlank()) { "ANTICIPATION_GATEWAY_REQUIRED" }
            require(Regex("[A-Za-z0-9_-]{43}").matches(deviceCredential)) { "ANTICIPATION_CREDENTIAL_INVALID" }
            val base = gatewayUrl.toHttpUrl()
            require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
                "ANTICIPATION_GATEWAY_INVALID"
            }
            Config(base.newBuilder().encodedPath("/v1/voice/anticipation").build().toString(), deviceCredential)
        } else null
        synchronized(lock) {
            if (config == next) return
            cancelLocked()
            config = next
        }
    }

    fun enabled(): Boolean = synchronized(lock) { config != null }
    fun snapshot(): Map<String, Any> = synchronized(lock) { mapOf("httpAccepted" to accepted,
        "httpQueued" to queued, "httpRefused" to refused, "httpStale" to stale,
        "httpResponses" to responses, "httpFailures" to failures, "httpTimeouts" to timeouts,
        "httpInFlight" to busy, "httpPendingFrames" to if (pending == null) 0 else 1) }
    fun cancellationTicket(): Long = synchronized(lock) { generation }
    fun cancel() = synchronized(lock) { cancelLocked() }

    private fun cancelLocked() {
        generation++
        call?.cancel()
        pending = null
        val selected = config
        val turn = activeTurn
        activeTurn = null
        if (selected != null && turn != null) cleanup.execute {
            runCatching {
                val url = selected.url.toHttpUrl().newBuilder().addQueryParameter("turnId", turn).build()
                http.newCall(Request.Builder().url(url).header("Authorization", "Bearer ${selected.credential}")
                    .delete().build()).execute().use { }
            }
        }
        // busy remains set until the cancelled POST exits: never queue replacement audio.
    }

    fun submit(turnId: String, sequence: Long, audioEndMs: Long, pcm16: ByteArray,
        speechFrames: List<Boolean>, sourceCutMonotonicMs: Long, ticket: Long, result: (Result?) -> Unit): Boolean {
        require(Regex("[A-Za-z0-9_.:-]{1,160}").matches(turnId))
        require(sequence in 0..10000 && audioEndMs == (sequence + 1) * 100)
        require(pcm16.size == 3200 && speechFrames.size == 5)
        val selected: Config
        val expected: Long
        val packet = Packet(turnId, sequence, audioEndMs, pcm16.copyOf(), speechFrames.toList(), sourceCutMonotonicMs, result)
        synchronized(lock) {
            selected = config ?: run { refused++; return false }
            val age = SystemClock.elapsedRealtime() - sourceCutMonotonicMs
            if (age !in 0..200) { stale++; return false }
            if (ticket != generation || (activeTurn != null && activeTurn != turnId) ||
                (activeTurn == null && sequence != 0L) || (activeTurn != null && sequence != nextSequence) ||
                (busy && (pending != null || workerTicket != ticket || activeTurn != turnId))) {
                refused++; return false
            }
            activeTurn = turnId
            nextSequence = sequence + 1
            accepted++
            if (busy) { pending = packet; queued++; return true }
            busy = true
            expected = generation
            workerTicket = expected
        }
        executor.execute {
            var frame = packet
            while (true) {
                var answer: Result? = null
                try {
                    val age = SystemClock.elapsedRealtime() - frame.sourceCutMonotonicMs
                    if (age !in 0 until 200) {
                        synchronized(lock) { stale++ }
                        error("ANTICIPATION_STALE")
                    }
                    val body = JSONObject(mapOf("turnId" to frame.turnId, "sequence" to frame.sequence, "audioEndMs" to frame.audioEndMs,
                        "sampleRate" to 16000, "channels" to 1, "format" to "pcm_s16le",
                        "pcmBase64" to Base64.encodeToString(frame.pcm16, Base64.NO_WRAP), "speechFrames" to frame.speechFrames)).toString()
                    val next = http.newCall(Request.Builder().url(selected.url)
                        .header("Authorization", "Bearer ${selected.credential}").header("Accept", "application/json")
                        .post(body.toRequestBody("application/json".toMediaType())).build())
                    synchronized(lock) {
                        check(generation == expected && config == selected)
                        call = next
                    }
                    val remaining = 200 - (SystemClock.elapsedRealtime() - frame.sourceCutMonotonicMs)
                    if (remaining !in 1..200) { synchronized(lock) { stale++ }; error("ANTICIPATION_STALE") }
                    next.timeout().timeout(remaining, TimeUnit.MILLISECONDS)
                    next.execute().use { response ->
                        check(response.isSuccessful && !response.isRedirect)
                        val bodyStream = response.body ?: error("ANTICIPATION_EMPTY")
                        check(bodyStream.contentLength() <= 4096)
                        val output = ByteArrayOutputStream()
                        bodyStream.byteStream().use { input ->
                            val buffer = ByteArray(1024)
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                check(output.size() + n <= 4096)
                                output.write(buffer, 0, n)
                            }
                        }
                        val value = JSONObject(output.toString("UTF-8"))
                        check(value.getString("turnId") == frame.turnId && value.getLong("sequence") == frame.sequence &&
                            value.getLong("audioEndMs") == frame.audioEndMs)
                        val status = value.getString("status")
                        check(status in setOf("ok", "skipped", "reset_required"))
                        val hint = if (value.isNull("hint")) null else value.getJSONObject("hint").let {
                            val id = it.getString("id"); val score = it.getDouble("score"); val lease = it.getLong("leaseMs")
                            check(status == "ok" && id.length in 1..160 && score.isFinite() && score in -1.0..1.0 && lease in 1..1500)
                            Hint(id, score, lease)
                        }
                        if (SystemClock.elapsedRealtime() - frame.sourceCutMonotonicMs !in 0..200) {
                            synchronized(lock) { stale++ }; error("ANTICIPATION_STALE")
                        }
                        answer = Result(status, hint)
                    }
                } catch (error: Exception) {
                    synchronized(lock) {
                        failures++
                        if (error is java.io.InterruptedIOException) timeouts++
                    }
                    // Local endpoint/final ASR continue normally. Do not log audio or credentials.
                }
                val next: Packet?
                val deliver: Boolean
                synchronized(lock) {
                    call = null
                    deliver = generation == expected && config == selected && activeTurn == frame.turnId
                    if (deliver) responses++
                    val failed = answer == null || answer?.status == "reset_required"
                    if (deliver && failed) generation++ // A lost packet cannot silently skip ahead in this stream.
                    next = if (deliver && !failed) pending else null
                    pending = null
                    if (next == null) busy = false
                }
                if (deliver) frame.result(answer)
                if (next == null) break
                frame = next
            }
        }
        return true
    }
}
