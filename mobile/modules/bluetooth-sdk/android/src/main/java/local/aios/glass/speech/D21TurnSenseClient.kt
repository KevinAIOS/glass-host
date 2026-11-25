package local.aios.glass.speech

import android.util.Base64
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/** Optional endpoint hint. Never waits for network IO on the capture/ASR worker. */
internal class D21TurnSenseClient {
    data class Result(val complete: Boolean, val label: String, val totalMs: Double)
    private data class Config(val url: String, val credential: String)
    private val lock = Any()
    private var config: Config? = null
    private var generation = 0L
    private var busy = false
    private var call: Call? = null
    private val executor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "D21TurnSenseHttp").apply { isDaemon = true }
    }
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).connectTimeout(400, TimeUnit.MILLISECONDS)
        .readTimeout(600, TimeUnit.MILLISECONDS).writeTimeout(600, TimeUnit.MILLISECONDS)
        .callTimeout(600, TimeUnit.MILLISECONDS).build()

    fun configure(gatewayUrl: String?, deviceCredential: String?, enabled: Boolean) {
        val next = if (enabled) {
            require(!gatewayUrl.isNullOrBlank() && !deviceCredential.isNullOrBlank()) { "ENDPOINT_GATEWAY_REQUIRED" }
            require(Regex("[A-Za-z0-9_-]{43}").matches(deviceCredential)) { "ENDPOINT_CREDENTIAL_INVALID" }
            val base = gatewayUrl.toHttpUrl()
            require(base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null) {
                "ENDPOINT_GATEWAY_INVALID"
            }
            Config(base.newBuilder().encodedPath("/v1/voice/endpoint").build().toString(), deviceCredential)
        } else null
        synchronized(lock) {
            if (config == next) return
            generation++; call?.cancel(); config = next
        }
    }

    fun enabled(): Boolean = synchronized(lock) { config != null }
    fun available(): Boolean = synchronized(lock) { config != null && !busy }
    fun cancellationTicket(): Long = synchronized(lock) { generation }

    fun cancel() = synchronized(lock) {
        generation++
        call?.cancel()
        // Keep busy until the old IO task really exits; never pile up replacements.
    }

    fun submit(token: String, pcm16: ByteArray, ticket: Long, result: (Result?) -> Unit): Boolean {
        require(pcm16.size in 800..256000 && pcm16.size % 2 == 0)
        require(Regex("[A-Za-z0-9_.:-]{1,160}").matches(token))
        val selected: Config
        val expected: Long
        synchronized(lock) {
            selected = config ?: return false
            if (busy || generation != ticket) return false
            busy = true
            expected = generation
        }
        executor.execute {
            var answer: Result? = null
            try {
                val body = JSONObject(mapOf("token" to token, "pcmBase64" to Base64.encodeToString(pcm16, Base64.NO_WRAP),
                    "sampleRate" to 16000, "channels" to 1, "format" to "pcm_s16le")).toString()
                val request = Request.Builder().url(selected.url).header("Authorization", "Bearer ${selected.credential}")
                    .header("Accept", "application/json").post(body.toRequestBody("application/json".toMediaType())).build()
                val next = http.newCall(request)
                synchronized(lock) {
                    if (generation != expected || config != selected) return@execute
                    call = next
                }
                next.execute().use { response ->
                    check(response.isSuccessful && !response.isRedirect) { "ENDPOINT_UNAVAILABLE" }
                    val responseBody = response.body ?: error("ENDPOINT_EMPTY")
                    check(responseBody.contentLength() <= 4096) { "ENDPOINT_RESPONSE_TOO_LARGE" }
                    val output = ByteArrayOutputStream()
                    responseBody.byteStream().use { input ->
                        val buffer = ByteArray(1024)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            check(output.size() + n <= 4096) { "ENDPOINT_RESPONSE_TOO_LARGE" }
                            output.write(buffer, 0, n)
                        }
                    }
                    val value = JSONObject(output.toString("UTF-8"))
                    check(value.getString("token") == token) { "ENDPOINT_TOKEN_MISMATCH" }
                    val labels = listOf("complete", "incomplete", "invalid")
                    val probabilities = value.getJSONObject("probabilities")
                    val p = labels.map { probabilities.getDouble(it) }
                    check(p.all { it.isFinite() && it in 0.0..1.0 } && kotlin.math.abs(p.sum() - 1.0) < 0.001)
                    val label = labels[p.indices.maxByOrNull { p[it] }!!]
                    check(label == value.getString("label") && value.getBoolean("prediction") == (label == "complete"))
                    val elapsed = value.getDouble("totalMs")
                    check(elapsed.isFinite() && elapsed in 0.0..10000.0)
                    answer = Result(label == "complete", label, elapsed)
                }
            } catch (_: Exception) {
                // Silence fallback owns errors/timeouts. Never log audio, URLs or credentials.
            } finally {
                synchronized(lock) {
                    call = null
                    busy = false
                    if (generation == expected && config == selected) result(answer)
                }
            }
        }
        return true
    }
}
