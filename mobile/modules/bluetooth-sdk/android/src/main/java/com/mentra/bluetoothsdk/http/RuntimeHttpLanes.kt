package com.mentra.bluetoothsdk.http

import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.HttpUrl

/** Realtime input must not wait behind unrelated 8s Experience long polls.
 * Keep the existing connection pool/TLS policy; only async admission is separate.
 * Four slots match the phone's existing four-frame admission bound. No retry,
 * extra capture, or model concurrency is introduced here.
 */
internal class RuntimeHttpLanes(private val normal: OkHttpClient) {
    private val realtime = normal.newBuilder().dispatcher(Dispatcher().apply {
        maxRequests = 4
        maxRequestsPerHost = 4
    }).build()

    fun client(url: HttpUrl): OkHttpClient = when (url.encodedPath) {
        "/api/v1/phone/perception/realtime-node/report",
        "/api/v1/phone/perception/realtime-node/config" -> realtime
        else -> normal
    }
}
