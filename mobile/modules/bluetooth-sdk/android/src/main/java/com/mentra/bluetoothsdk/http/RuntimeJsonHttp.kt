package com.mentra.bluetoothsdk.http

import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.kotlin.Promise
import android.os.SystemClock
import android.util.Log
import okhttp3.EventListener
import okhttp3.Connection
import okhttp3.Protocol
import java.net.InetSocketAddress
import java.net.Proxy
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.ProtocolException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** JSON completion runs off JS/UI threads and shares RN's connection pool.
 * Realtime input admission is isolated from unrelated long polls. No retries, cookie authority, or redirect credential forwarding.
 * Existing callers own admission; no new payload/account-size limit is imposed.
 */
class RuntimeJsonHttp {
    private class SingleExchange { val started = AtomicBoolean(false) }
    // Only this endpoint is traced. No headers, URL, body, host or credentials.
    private class Trace(val id: String) : EventListener() {
        private val start = SystemClock.elapsedRealtime()
        fun mark(phase: String, detail: String = "") {
            Log.i("AIOS_REALITY_HTTP", "id=$id phase=$phase elapsed_ms=${SystemClock.elapsedRealtime() - start} $detail")
        }
        override fun callStart(call: Call) = mark("call_start")
        override fun dnsStart(call: Call, domainName: String) = mark("dns_start")
        override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<java.net.InetAddress>) = mark("dns_end")
        override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) = mark("connect_start")
        override fun connectEnd(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy, protocol: Protocol?) = mark("connect_end")
        override fun secureConnectStart(call: Call) = mark("tls_start")
        override fun secureConnectEnd(call: Call, handshake: okhttp3.Handshake?) = mark("tls_end")
        override fun connectionAcquired(call: Call, connection: Connection) = mark("connection_acquired")
        override fun requestHeadersStart(call: Call) = mark("headers_start")
        override fun requestHeadersEnd(call: Call, request: Request) = mark("headers_end")
        override fun requestBodyStart(call: Call) = mark("body_start")
        override fun requestBodyEnd(call: Call, byteCount: Long) = mark("body_end", "bytes=$byteCount")
        override fun responseHeadersStart(call: Call) = mark("response_headers_start")
        override fun responseHeadersEnd(call: Call, response: Response) = mark("response_headers_end", "status=${response.code}")
        override fun responseBodyStart(call: Call) = mark("response_body_start")
        override fun responseBodyEnd(call: Call, byteCount: Long) = mark("response_body_end", "bytes=$byteCount")
        override fun callEnd(call: Call) = mark("call_end")
        override fun callFailed(call: Call, ioe: IOException) = mark("call_failed")
    }
    private val queueSamples = java.util.concurrent.atomic.AtomicInteger()
    private fun queueSnapshot(call: Call): String {
        // Static route vocabulary only. Never print URL authority, query values,
        // account/product/session IDs, bodies or credentials from other calls.
        val words = setOf("api", "v1", "phone", "perception", "realtime-node", "report", "config",
            "code", "outbox", "inbox", "wait", "events", "sessions", "runs", "outputs", "receipt",
            "platform", "products", "experience-config", "library", "catalog", "health", "capabilities",
            "camera", "layer2", "submit", "source", "start", "signals", "leases", "heartbeat", "subscriptions", "stream", "tts", "audio", "status")
        fun category(c: Call): String {
            val r = c.request()
            val route = r.url.pathSegments.joinToString("/") { if (it in words) it else ":id" }
            val wait = r.url.queryParameter("wait_ms")?.toLongOrNull()?.coerceIn(0, 30000) ?: 0
            return "${r.method}:/$route:wait_ms=$wait:same_host=${r.url.host == call.request().url.host}"
        }
        return "active=" + client.dispatcher.runningCalls().take(64).groupingBy(::category).eachCount() +
            " waiting=" + client.dispatcher.queuedCalls().take(64).groupingBy(::category).eachCount()
    }
    private val lock = Any()
    private val calls = mutableMapOf<String, Call>()
    private val cancelled = linkedMapOf<String, Long>()
    private var cancelledBefore = 0L
    private var closed = false
    private val client by lazy {
        OkHttpClientProvider.getOkHttpClient().newBuilder()
            .eventListenerFactory { call -> call.request().tag(Trace::class.java) ?: EventListener.NONE }
            .followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).cookieJar(CookieJar.NO_COOKIES)
            .authenticator(Authenticator.NONE).proxyAuthenticator(Authenticator.NONE)
            .addNetworkInterceptor { chain ->
                // retryOnConnectionFailure(false) does not disable every HTTP
                // follow-up (notably 503 Retry-After: 0). Inspect the ORIGINAL
                // Call request tag, so a follow-up cannot discard this guard.
                // This runs before CallServerInterceptor sends headers/body.
                val once = chain.call().request().tag(SingleExchange::class.java)
                    ?: throw ProtocolException("Runtime HTTP exchange identity missing")
                if (!once.started.compareAndSet(false, true))
                    throw ProtocolException("Runtime HTTP automatic follow-up forbidden")
                chain.proceed(chain.request())
            }
            .callTimeout(30, TimeUnit.SECONDS).build()
    }

    private val lanes by lazy { RuntimeHttpLanes(client) }

    fun request(id: String, url: String, method: String, headers: Map<String, String>,
                body: String?, redirect: String, promise: Promise) {
        var registered: Call? = null
        var trace: Trace? = null
        try {
            local.aios.glass.AiosRuntimeControl.requireRunning()
            require(redirect == "error" || redirect == "follow") { "Unsupported redirect policy" }
            val created = id.substringBefore(':').toLongOrNull()
                ?: throw IllegalArgumentException("Invalid request identity")
            val builder = Request.Builder().url(url).tag(SingleExchange::class.java, SingleExchange())
            require(builder.build().url.let { it.username.isEmpty() && it.password.isEmpty() }) { "URL credentials are forbidden" }
            if (builder.build().url.encodedPath == "/api/v1/phone/perception/realtime-node/report") {
                // Request IDs come from our adapter; enforce a log-safe bound.
                if (id.length <= 100 && id.matches(Regex("[A-Za-z0-9:.-]+"))) {
                    trace = Trace(id)
                    builder.tag(Trace::class.java, trace)
                    trace?.mark("native_enter")
                }
            }
            val upper = method.uppercase(java.util.Locale.ROOT)
            require(upper in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")) { "Unsupported method" }
            require(body == null || (upper != "GET" && upper != "HEAD")) { "Body not allowed" }
            headers.forEach { (name, value) ->
                require(!name.equals("cookie", true) && !name.equals("host", true)) { "Unsupported authority header" }
                builder.header(name, value)
            }
            val media = headers.entries.firstOrNull { it.key.equals("content-type", true) }?.value?.toMediaTypeOrNull()
            val payload = body?.toRequestBody(media)
                ?: if (upper in setOf("POST", "PUT", "PATCH")) "".toRequestBody(media) else null
            val request = builder.method(upper, payload).build()
            val transport = lanes.client(request.url)
            val call = transport.newCall(request)
            synchronized(lock) {
                val now = System.currentTimeMillis()
                cancelled.entries.removeAll { now - it.value > 60_000 }
                local.aios.glass.AiosRuntimeControl.requireRunning()
                check(!closed) { "Runtime HTTP closed" }
                check(created > cancelledBefore && created <= now + 5_000 && now - created <= 30_000 && !cancelled.containsKey(id)) { "Runtime HTTP cancelled or stale" }
                check(!calls.containsKey(id)) { "Duplicate request identity" }
                calls[id] = call
                registered = call
            }
            trace?.mark("enqueue", "queued=${transport.dispatcher.queuedCallsCount()} running=${transport.dispatcher.runningCallsCount()} max_per_host=${transport.dispatcher.maxRequestsPerHost}")
            if (trace != null && queueSamples.getAndIncrement() < 120) trace?.mark("queue_owners", queueSnapshot(call))
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, error: IOException) {
                    synchronized(lock) { if (calls[id] === call) calls.remove(id) }
                    trace?.mark("callback_failure")
                    promise.reject("RUNTIME_HTTP_FAILED", "Runtime HTTP failed or cancelled", error)
                }
                override fun onResponse(call: Call, response: Response) {
                    trace?.mark("callback_headers")
                    try {
                        response.use {
                            // AIOS JSON endpoints are direct. Never resend mutating bodies
                            // or explicit credentials to any redirected destination.
                            if (it.code in 300..399) {
                                promise.reject("RUNTIME_HTTP_REDIRECT", "Runtime HTTP redirects are forbidden", null)
                                return
                            }
                            val text = it.body?.string() ?: ""
                            check(!call.isCanceled()) { "Runtime HTTP cancelled" }
                            val responseHeaders = it.headers.names().associateWith { name -> it.headers.values(name).joinToString(", ") }
                            trace?.mark("bridge_resolve")
                            promise.resolve(mapOf("status" to it.code, "statusText" to it.message,
                                "url" to it.request.url.toString(), "headers" to responseHeaders, "body" to text))
                        }
                    } catch (error: Exception) {
                        promise.reject("RUNTIME_HTTP_FAILED", "Runtime HTTP response failed or cancelled", error)
                    } finally {
                        synchronized(lock) { if (calls[id] === call) calls.remove(id) }
                    }
                }
            })
        } catch (error: Exception) {
            trace?.mark("request_rejected")
            synchronized(lock) { if (registered != null && calls[id] === registered) calls.remove(id) }
            registered?.cancel()
            promise.reject("RUNTIME_HTTP_REJECTED", "Runtime HTTP request rejected", error)
        }
    }

    fun cancel(id: String) {
        synchronized(lock) {
            calls.remove(id)?.cancel()
            val now = System.currentTimeMillis()
            cancelled.entries.removeAll { now - it.value > 60_000 }
            // A cancellation can beat Expo's async request registration. Bound
            // bookkeeping without evicting an identity into permission to run.
            if (cancelled.size >= 256) { cancelledBefore = now; cancelled.clear() }
            cancelled[id] = now
        }
    }

    fun cancelForPause() {
        synchronized(lock) {
            cancelledBefore = System.currentTimeMillis()
            calls.values.forEach { it.cancel() }
            calls.clear()
        }
    }

    fun close() {
        synchronized(lock) {
            closed = true
            calls.values.forEach { it.cancel() }
            calls.clear()
            cancelled.clear()
        }
    }
}
