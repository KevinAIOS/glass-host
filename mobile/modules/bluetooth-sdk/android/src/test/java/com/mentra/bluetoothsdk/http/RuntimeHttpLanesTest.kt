package com.mentra.bluetoothsdk.http

import org.junit.Test
import org.junit.Assert.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.io.IOException

class RuntimeHttpLanesTest {
    @Test fun boundedRealtimeSharesPoolButNotLongPollAdmission() {
        val base = OkHttpClient()
        val lanes = RuntimeHttpLanes(base)
        val report = lanes.client("http://localhost/api/v1/phone/perception/realtime-node/report".toHttpUrl())
        assertNotSame(base.dispatcher, report.dispatcher)
        assertSame(base.connectionPool, report.connectionPool)
        assertEquals(4, report.dispatcher.maxRequests)
        assertEquals(4, report.dispatcher.maxRequestsPerHost)
        assertSame(report, lanes.client("http://localhost/api/v1/phone/perception/realtime-node/config".toHttpUrl()))
        assertSame(base, lanes.client("http://localhost/api/v1/phone/code/outbox?wait_ms=8000".toHttpUrl()))
        assertSame(base, lanes.client("http://localhost/api/v1/phone/perception/realtime-node/report/extra".toHttpUrl()))
    }
    @Test fun occupiedLongPollSlotDoesNotBlockRealtimeAndCancellationStillWorks() {
        val server = ServerSocket(0)
        val release = CountDownLatch(1)
        val held = CountDownLatch(1)
        val done = CountDownLatch(1)
        val workers = java.util.Collections.synchronizedList(mutableListOf<Thread>())
        val accept = Thread {
            try { while (!server.isClosed) {
                val socket = server.accept()
                val worker = Thread {
                    socket.use {
                        val reader = it.getInputStream().bufferedReader()
                        val line = reader.readLine() ?: return@use
                        while (!reader.readLine().isNullOrEmpty()) { }
                        if (line.contains("/hold")) { held.countDown(); release.await(5, TimeUnit.SECONDS) }
                        it.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray())
                    }
                }; workers.add(worker); worker.start()
            }} catch (_: IOException) { }
        }; accept.start()
        val base = OkHttpClient.Builder().dispatcher(Dispatcher().apply {maxRequestsPerHost = 1}).build()
        val lanes = RuntimeHttpLanes(base)
        val root = "http://127.0.0.1:${server.localPort}"
        fun callback(latch: CountDownLatch? = null) = object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) {response.close(); latch?.countDown()}
        }
        val hold = base.newCall(Request.Builder().url("$root/hold").build())
        val queued = base.newCall(Request.Builder().url("$root/ordinary").build())
        val request = Request.Builder().url("$root/api/v1/phone/perception/realtime-node/report").build()
        val fast = lanes.client(request.url).newCall(request)
        try {
            hold.enqueue(callback()); assertTrue(held.await(2, TimeUnit.SECONDS))
            queued.enqueue(callback()); assertEquals(1, base.dispatcher.queuedCallsCount())
            fast.enqueue(callback(done)); assertTrue(done.await(2, TimeUnit.SECONDS))
            assertEquals(1, base.dispatcher.queuedCallsCount())
            queued.cancel(); assertTrue(queued.isCanceled())
        } finally {
            release.countDown(); hold.cancel(); queued.cancel(); fast.cancel(); server.close(); accept.join(2000)
            synchronized(workers) {workers.forEach {it.join(2000)}}
            base.dispatcher.executorService.shutdownNow(); lanes.client(request.url).dispatcher.executorService.shutdownNow()
            base.connectionPool.evictAll()
        }
    }
}
