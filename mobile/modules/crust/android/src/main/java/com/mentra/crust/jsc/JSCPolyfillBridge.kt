package com.mentra.crust.jsc

import android.util.Log
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import okhttp3.Dns
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.Call
import okhttp3.Callback
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import org.json.JSONArray
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import android.util.Base64

/**
 * Native bridge for the network polyfills that can't be implemented in
 * pure JS (fetch, WebSocket). Mirrors iOS [JSCPolyfillBridge.swift].
 *
 * Each request opens an OkHttp call that outlives the originating
 * __dispatch invocation, so we route the response back via
 * [JSCRuntime.dispatchToJs] when the call completes. The JS polyfill's
 * Promise correlator (the `__mentraSendRequest` reqId map) takes it from
 * there.
 *
 * Microtask discipline: the response evaluator goes through the
 * QuickJs.evaluate path (bridge re-entry) which drains pending Promise
 * jobs automatically. We never need to call QuickJS's private
 * `JS_ExecutePendingJob` — see the spec's Android microtask section.
 */
object JSCPolyfillBridge {
    private const val TAG = "MentraJS.PolyfillBridge"
    @Volatile private var connectivityManager: ConnectivityManager? = null
    private val localNetworkClients = ConcurrentHashMap<Network, OkHttpClient>()

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .dns(object : Dns {
                override fun lookup(hostname: String): List<java.net.InetAddress> {
                    AiosServiceIsolation.checkHost(hostname)
                    return Dns.SYSTEM.lookup(hostname)
                }
            })
            .addInterceptor { chain ->
                AiosServiceIsolation.checkHost(chain.request().url.host)
                chain.proceed(chain.request())
            }
            .addNetworkInterceptor { chain ->
                AiosServiceIsolation.checkHost(chain.request().url.host)
                chain.proceed(chain.request())
            }
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .callTimeout(120, TimeUnit.SECONDS)
            .build()
    }

    data class HttpResult(
        val status: Int,
        val statusText: String,
        val headers: Map<String, String>,
        val body: String,
    )

    /** Shared OkHttp execution path for host cloud-client requests. */
    fun executeHttp(method: String, url: String, headers: Map<String, String>, bodyString: String?): HttpResult {
        val builder = Request.Builder().url(url)
        for ((name, value) in headers) builder.header(name, value)
        val contentType = headers.entries
            .firstOrNull { (name, _) -> name.equals("content-type", ignoreCase = true) }
            ?.value
        val upperMethod = method.uppercase()
        val requestBody = when {
            bodyString != null -> bodyString.toRequestBody((contentType ?: "application/octet-stream").toMediaTypeOrNull())
            upperMethod == "POST" || upperMethod == "PUT" || upperMethod == "PATCH" -> "".toRequestBody(null)
            else -> null
        }
        builder.method(upperMethod, requestBody)
        val request = builder.build()
        clientForHost(request.url.host).newCall(request).execute().use { response ->
            val responseHeaders = mutableMapOf<String, String>()
            for (name in response.headers.names()) {
                responseHeaders[name.lowercase()] = response.headers.values(name).joinToString(", ")
            }
            return HttpResult(
                status = response.code,
                statusText = response.message,
                headers = responseHeaders,
                body = response.body?.string() ?: "",
            )
        }
    }

    fun configureNetwork(context: Context) {
        if (connectivityManager != null) return
        synchronized(this) {
            if (connectivityManager == null) {
                AiosServiceIsolation.configure(context)
                connectivityManager = context.getSystemService(ConnectivityManager::class.java)
            }
        }
    }

    /** Idempotent. Call once on host boot, after the dispatcher is created. */
    fun install(runtime: JSCRuntime, context: Context) {
        configureNetwork(context)
        installFetch(runtime)
        installWebSocket(runtime)
    }

    /** The system default may be cellular even while the phone is on the backend's LAN. */
    private fun clientForHost(host: String): OkHttpClient {
        val octets = host.split('.').map { it.toIntOrNull() ?: return httpClient }
        if (octets.size != 4 || octets.any { it !in 0..255 }) return httpClient
        val address = InetAddress.getByAddress(octets.map { it.toByte() }.toByteArray()) as Inet4Address
        val bytes = octets
        if (!(bytes[0] == 10 || (bytes[0] == 172 && bytes[1] in 16..31) ||
                    (bytes[0] == 192 && bytes[1] == 168))) return httpClient
        val manager = connectivityManager ?: return httpClient
        val network = manager.allNetworks.firstOrNull { candidate ->
            manager.getNetworkCapabilities(candidate)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true &&
                manager.getLinkProperties(candidate)?.linkAddresses?.any { link ->
                    val local = link.address as? Inet4Address ?: return@any false
                    val prefix = link.prefixLength
                    if (prefix !in 1..32) return@any false
                    val left = local.address
                    val right = address.address
                    (0..3).all { index ->
                        val bits = (prefix - index * 8).coerceIn(0, 8)
                        val mask = if (bits == 0) 0 else 0xff shl (8 - bits) and 0xff
                        (left[index].toInt() and mask) == (right[index].toInt() and mask)
                    }
                } == true
        } ?: return httpClient
        return localNetworkClients.computeIfAbsent(network) {
            httpClient.newBuilder().socketFactory(network.socketFactory)
                .connectionPool(ConnectionPool()).build()
        }
    }

    private data class SocketKey(val packageName: String, val sid: String)
    private data class RequestOwner(val packageName: String, val lease: Any)
    private val sockets = ConcurrentHashMap<SocketKey, OkSocketRecord>()
    private val calls = ConcurrentHashMap<Call, RequestOwner>()

    fun release(packageName: String, lease: Any) {
        for ((key, rec) in sockets) if (key.packageName == packageName && rec.lease === lease && sockets.remove(key, rec)) rec.socket?.cancel()
        for ((call, owner) in calls) if (owner.packageName == packageName && owner.lease === lease && calls.remove(call, owner)) call.cancel()
    }

    private data class OkSocketRecord(
        val packageName: String,
        val lease: Any,
        @Volatile var socket: WebSocket? = null,
        @Volatile var closedSent: Boolean = false,
    )

    private fun installWebSocket(runtime: JSCRuntime) {
        runtime.dispatcher.register("ws", "open") { packageName, args, _ ->
            val req = args.firstOrNull() as? Map<*, *>
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.open expects {sid, url, protocols?}")
            val sid = req["sid"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.open: missing sid")
            val url = req["url"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.open: missing url")
            val protocols = (req["protocols"] as? List<*>)?.mapNotNull { it as? String } ?: emptyList()
            if (sid.length !in 1..128) return@register JSCDispatchOutcome.Error("INVALID_ARGS", "Invalid socket id")
            val lease = runtime.contextIdentity(packageName)
                ?: return@register JSCDispatchOutcome.Error("SESSION_CLOSED", "Context stopped")
            val builder = Request.Builder().url(url)
            if (protocols.isNotEmpty()) builder.header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
            val key = SocketKey(packageName, sid)
            val record = OkSocketRecord(packageName, lease)
            if (sockets.keys.count { it.packageName == packageName } >= 32 || sockets.putIfAbsent(key, record) != null)
                return@register JSCDispatchOutcome.Error("SOCKET_LIMIT", "Socket already open or limit reached")
            val listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) {
                    if (sockets[key] !== record) return
                    val proto = response.header("Sec-WebSocket-Protocol")
                    val payload = if (proto.isNullOrEmpty()) emptyMap<String, Any?>() else mapOf("protocol" to proto)
                    deliverEvent(runtime, packageName, lease, sid, "open", payload)
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (sockets[key] !== record) return
                    deliverEvent(runtime, packageName, lease, sid, "message", mapOf("kind" to "text", "data" to text))
                }
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    if (sockets[key] !== record) return
                    val b64 = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
                    deliverEvent(runtime, packageName, lease, sid, "message", mapOf("kind" to "binary", "data" to b64))
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (!sockets.remove(key, record)) return
                    val rec = record
                    if (!rec.closedSent) {
                        rec.closedSent = true
                        deliverEvent(runtime, packageName, lease, sid, "close", mapOf("code" to code, "reason" to reason))
                    }
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: okhttp3.Response?) {
                    if (!sockets.remove(key, record)) return
                    deliverEvent(runtime, packageName, lease, sid, "error", mapOf("message" to "WebSocket failed"))
                    val rec = record
                    if (!rec.closedSent) {
                        rec.closedSent = true
                        deliverEvent(runtime, packageName, lease, sid, "close", mapOf("code" to 1006, "reason" to "WebSocket failed"))
                    }
                }
            }
            try {
                val request = builder.build()
                record.socket = clientForHost(request.url.host).newWebSocket(request, listener)
                if (sockets[key] !== record || runtime.contextIdentity(packageName) !== lease) {
                    sockets.remove(key, record)
                    record.socket?.cancel()
                }
            } catch (e: Exception) {
                sockets.remove(key, record)
                throw e
            }
            JSCDispatchOutcome.Sync("null")
        }

        runtime.dispatcher.register("ws", "send") { packageName, args, _ ->
            val req = args.firstOrNull() as? Map<*, *>
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send expects {sid, kind, payload}")
            val sid = req["sid"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: missing sid")
            val kind = req["kind"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: missing kind")
            val payload = req["payload"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: missing payload")
            val rec = sockets[SocketKey(packageName, sid)]
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: unknown sid")
            if (rec.lease !== runtime.contextIdentity(packageName)) return@register JSCDispatchOutcome.Error("SESSION_CLOSED", "Context stopped")
            val socket = rec.socket ?: return@register JSCDispatchOutcome.Error("SOCKET_NOT_READY", "Socket not ready")
            val ok = when (kind) {
                "text" -> socket.send(payload)
                "binary" -> {
                    val bytes = try {
                        Base64.decode(payload, Base64.DEFAULT)
                    } catch (e: IllegalArgumentException) {
                        return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: bad base64")
                    }
                    socket.send(bytes.toByteString())
                }
                else -> return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.send: kind must be text|binary")
            }
            if (!ok) {
                Log.w(TAG, "ws.send returned false for sid=$sid (queue full?)")
            }
            JSCDispatchOutcome.Sync("null")
        }

        runtime.dispatcher.register("ws", "close") { packageName, args, _ ->
            val req = args.firstOrNull() as? Map<*, *>
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.close expects {sid, code?, reason?}")
            val sid = req["sid"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "ws.close: missing sid")
            val rec = sockets[SocketKey(packageName, sid)] ?: return@register JSCDispatchOutcome.Sync("null")
            val code = (req["code"] as? Number)?.toInt() ?: 1000
            val reason = (req["reason"] as? String) ?: ""
            if (rec.lease !== runtime.contextIdentity(packageName)) return@register JSCDispatchOutcome.Error("SESSION_CLOSED", "Context stopped")
            rec.socket?.close(code, reason)
            JSCDispatchOutcome.Sync("null")
        }
    }

    private fun deliverEvent(
        runtime: JSCRuntime,
        packageName: String,
        lease: Any,
        sid: String,
        wsType: String,
        payload: Map<String, Any?>,
    ) {
        val envelope = JSONObject().apply {
            put("kind", "ws-event")
            put("sid", sid)
            put("wsType", wsType)
            put("payload", JSONObject(payload as Map<*, *>))
        }
        runtime.dispatchToJs(packageName, envelope.toString(), lease)
    }

    private fun installFetch(runtime: JSCRuntime) {
        runtime.dispatcher.register("fetch", "request") { packageName, args, reqId ->
            val req = args.firstOrNull() as? Map<*, *>
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "fetch.request expects {url,...}")
            val url = req["url"] as? String
                ?: return@register JSCDispatchOutcome.Error("INVALID_ARGS", "fetch.request: missing url")
            if (reqId == null) {
                return@register JSCDispatchOutcome.Error("INVALID_ARGS", "fetch.request requires reqId (use __mentraSendRequest)")
            }

            val lease = runtime.contextIdentity(packageName)
                ?: return@register JSCDispatchOutcome.Error("SESSION_CLOSED", "Context stopped")
            if (calls.values.count { it.packageName == packageName } >= 64)
                return@register JSCDispatchOutcome.Error("REQUEST_LIMIT", "Too many pending requests")
            val method = (req["method"] as? String) ?: "GET"
            val headers = (req["headers"] as? Map<*, *>)?.mapNotNull { (k, v) ->
                val ks = k as? String ?: return@mapNotNull null
                val vs = (v as? String) ?: v?.toString() ?: return@mapNotNull null
                ks to vs
            }?.toMap() ?: emptyMap()
            val bodyString = req["body"] as? String

            val builder = Request.Builder().url(url)
            for ((k, v) in headers) builder.header(k, v)
            // HTTP header names are case-insensitive. The JS fetch caller will
            // commonly provide `Content-Type`; a direct lowercase map lookup
            // misses that value and causes OkHttp to emit application/octet-stream.
            val contentType = headers.entries
                .firstOrNull { (name, _) -> name.equals("content-type", ignoreCase = true) }
                ?.value
            val body = if (bodyString.isNullOrEmpty()) null else bodyString.toRequestBody(
                (contentType ?: "application/octet-stream").toMediaTypeOrNull()
            )
            builder.method(method.uppercase(), body)

            val request = builder.build()
            val call = clientForHost(request.url.host).newCall(request)
            calls[call] = RequestOwner(packageName, lease)
            if (runtime.contextIdentity(packageName) !== lease) { calls.remove(call); call.cancel(); return@register JSCDispatchOutcome.Error("SESSION_CLOSED", "Context stopped") }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    calls.remove(call)
                    Log.w(TAG, "fetch failed for $packageName (${call.request().url.host}): ${e.javaClass.simpleName}: ${e.message}")
                    deliverError(runtime, packageName, lease, reqId, "Network request failed")
                }

                override fun onResponse(call: Call, response: Response) {
                    try { response.use { r ->
                        val status = r.code
                        val statusText = r.message
                        val headerMap = mutableMapOf<String, String>()
                        for (name in r.headers.names()) {
                            headerMap[name.lowercase()] = r.headers.values(name).joinToString(", ")
                        }
                        val bodyStr = try {
                            r.body?.string() ?: ""
                        } catch (e: Throwable) {
                            Log.w(TAG, "fetch response body unavailable")
                            ""
                        }
                        val envelope = JSONObject().apply {
                            put("kind", "response")
                            put("reqId", reqId)
                            put("ok", true)
                            put("result", JSONObject().apply {
                                put("status", status)
                                put("statusText", statusText)
                                put("headers", JSONObject(headerMap as Map<*, *>))
                                put("body", bodyStr)
                                put("ok", status in 200..299)
                            })
                        }
                        runtime.dispatchToJs(packageName, envelope.toString(), lease)
                    } } finally { calls.remove(call) }
                }
            })
            JSCDispatchOutcome.Async
        }
    }

    private fun deliverError(runtime: JSCRuntime, packageName: String, lease: Any, reqId: String, message: String) {
        val envelope = JSONObject().apply {
            put("kind", "response")
            put("reqId", reqId)
            put("ok", false)
            put("error", JSONObject().apply {
                put("code", "NATIVE_THROW")
                put("message", message)
            })
        }
        runtime.dispatchToJs(packageName, envelope.toString(), lease)
    }
}
