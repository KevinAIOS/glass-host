package local.aios.glass.speech

import android.os.SystemClock
import java.util.ArrayDeque
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

/** Ephemeral PCM fan-out to the paired Gateway. Never sees a model API key or touches capture. */
internal class D21CloudAsrClient(
    private val monotonicMs: () -> Long = { SystemClock.elapsedRealtime() },
    private val createSocket: ((Request, WebSocketListener) -> WebSocket)? = null,
) {
    private data class Config(val url: String, val credential: String)
    private inner class Turn(val id: String, val config: Config) {
        val choice = D21AsrChoice()
        val queue = ArrayDeque<ByteArray>()
        var queuedBytes = 0
        var totalBytes = 0
        var ready = false
        var finished = false
        var failed = false
        var socket: WebSocket? = null
        var callback: ((D21AsrChoice.Decision) -> Unit)? = null
        var timer: ScheduledFuture<*>? = null
        var transform: (String) -> String = { it }
        var rawFinal: String? = null
    }
    private val lock = Any()
    private val deliveries = ArrayDeque<() -> Unit>()
    private fun <T> locked(block: () -> T): T {
        val (value, callbacks) = synchronized(lock) {
            val value = block()
            val callbacks = deliveries.toList()
            deliveries.clear()
            Pair(value, callbacks)
        }
        callbacks.forEach { it() }
        return value
    }
    private var config: Config? = null
    private var revision = 0L
    fun configurationTicket(): Long = locked { revision }
    private val turns = HashMap<String, Turn>()
    private val timer = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "D21CloudAsrDeadline").apply { isDaemon = true }
    }
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).connectTimeout(2, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS).build()

    fun enabled(): Boolean = locked { config != null }

    fun configure(baseUrl: String?, credential: String?, enabled: Boolean, changed: () -> Unit = {}) {
        val next = if (enabled) {
            require(!baseUrl.isNullOrBlank() && !credential.isNullOrBlank()) { "CLOUD_ASR_GATEWAY_REQUIRED" }
            require(Regex("[A-Za-z0-9_-]{43}").matches(credential)) { "CLOUD_ASR_CREDENTIAL_INVALID" }
            val base = baseUrl.toHttpUrl()
            require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
                "CLOUD_ASR_GATEWAY_INVALID"
            }
            Config(base.newBuilder().encodedPath("/v1/voice/asr").build().toString(), credential)
        } else null
        locked {
            if (config == next) return@locked
            revision++
            changed()
            cancelLocked()
            config = next
        }
    }

    fun begin(id: String, seed: ByteArray, ticket: Long) {
        locked {
            val selected = config ?: return@locked
            if (ticket != revision || turns.containsKey(id) || turns.size >= 2 || seed.size > MAX_BYTES) return@locked
            val turn = Turn(id, selected)
            turns[id] = turn
            append(turn, seed)
            turn.socket = (createSocket ?: http::newWebSocket)(Request.Builder().url(selected.url)
                .header("Authorization", "Bearer ${selected.credential}").build(), object : WebSocketListener() {
                override fun onOpen(ws: WebSocket, response: Response) = locked {
                    if (turns[id] !== turn) { ws.cancel(); return@locked }
                    turn.socket = ws
                    if (!ws.send(JSONObject(mapOf("type" to "start", "utteranceId" to id)).toString())) fail(turn)
                }
                override fun onMessage(ws: WebSocket, text: String) = locked {
                    if (turns[id] !== turn) return@locked
                    if (text.length > 100_000) { fail(turn); return@locked }
                    try {
                        val message = JSONObject(text)
                        when (message.optString("type")) {
                            "ready" -> {
                                turn.ready = true
                                while (turn.queue.isNotEmpty()) {
                                    val pcm = turn.queue.removeFirst(); turn.queuedBytes -= pcm.size
                                    if (!ws.send(pcm.toByteString())) { fail(turn); return@locked }
                                }
                                if (turn.finished && !ws.send("{\"type\":\"finish\"}")) fail(turn)
                            }
                            "final" -> {
                                if (!turn.finished || message.optString("utteranceId") != id) { fail(turn); return@locked }
                                turn.rawFinal = message.optString("text")
                                val callback = turn.callback
                                if (callback != null) deliver(turn, turn.choice.cloudFinal(turn.transform(turn.rawFinal!!), now()))
                            }
                            "error" -> fail(turn)
                        }
                    } catch (_: Exception) { fail(turn) }
                }
                override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) = locked {
                    if (turns[id] === turn) fail(turn)
                }
                override fun onClosed(ws: WebSocket, code: Int, reason: String) = locked {
                    if (turns[id] === turn && turn.rawFinal == null) fail(turn)
                }
            })
        }
    }

    fun pcm(id: String, bytes: ByteArray) = locked {
        val turn = turns[id] ?: return@locked
        if (!turn.finished && !turn.failed) append(turn, bytes)
    }

    /** Called at local text readiness; does not block the capture/decode thread. */
    fun finish(id: String, text: String, readyAt: Long, transform: (String) -> String,
               callback: (D21AsrChoice.Decision) -> Unit) = locked {
        val turn = turns[id]
        if (turn == null) { deliveries.addLast { callback(D21AsrChoice.Decision(text, "local", 0)) }; return@locked }
        if (turn.callback != null) return@locked
        turn.finished = true
        turn.callback = callback
        turn.transform = transform
        if (turn.ready && turn.socket?.send("{\"type\":\"finish\"}") != true) fail(turn)
        if (turns[id] !== turn) return@locked
        if (turn.failed) turn.choice.unavailable(now())
        turn.rawFinal?.let { turn.choice.cloudFinal(transform(it), now()) }
        val result = turn.choice.localReady(text, readyAt)
        if (result != null) { deliver(turn, result); return@locked }
        val remaining = (readyAt+D21AsrChoice.WAIT_MS-now()).coerceAtLeast(0)
        turn.timer = timer.schedule({ locked {
            if (turns[id] === turn) deliver(turn, turn.choice.timeout(now()))
        } }, remaining, TimeUnit.MILLISECONDS)
    }

    fun cancel(id: String) = locked { turns.remove(id)?.let { close(it) } }
    fun cancelAll() = locked { cancelLocked() }
    private fun cancelLocked() { val old = turns.values.toList(); turns.clear(); old.forEach { close(it) } }
    private fun close(turn: Turn) { turn.choice.cancel(); turn.timer?.cancel(false); turn.queue.clear(); turn.socket?.cancel() }
    private fun append(turn: Turn, bytes: ByteArray) {
        turn.totalBytes += bytes.size
        if (turn.totalBytes > MAX_BYTES || bytes.size % 2 != 0) { fail(turn); return }
        if (turn.ready) {
            if (turn.socket?.send(bytes.toByteString()) != true) fail(turn)
        } else {
            turn.queue.addLast(bytes.copyOf()); turn.queuedBytes += bytes.size
        }
    }
    private fun fail(turn: Turn) {
        if (turn.failed) return
        turn.failed = true
        turn.queue.clear(); turn.queuedBytes = 0
        turn.socket?.cancel()
        deliver(turn, turn.choice.unavailable(now()))
    }
    private fun deliver(turn: Turn, decision: D21AsrChoice.Decision?) {
        if (decision == null || turns[turn.id] !== turn) return
        val callback = turn.callback ?: return
        turns.remove(turn.id); close(turn)
        deliveries.addLast { callback(decision) }
    }
    private fun now() = monotonicMs()
    // Current 20s maximum turn plus the existing 1.8s wake pre-roll, PCM16 mono 16k.
    companion object { private const val MAX_BYTES = 22 * 32000 }
}
