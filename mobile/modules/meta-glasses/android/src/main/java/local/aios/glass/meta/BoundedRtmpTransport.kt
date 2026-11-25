package local.aios.glass.meta

import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.io.DataInputStream
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLongArray
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/** Keeps librtmp's blocking I/O on an interruptible, owned loopback connection. */
internal class BoundedRtmpTransport {
    data class Connection(val url: String, val proxyPort: Int)
    @Volatile private var closed = false
    @Volatile private var remote: Socket? = null
    @Volatile private var local: Socket? = null
    @Volatile private var listener: ServerSocket? = null
    private val writes = AtomicLongArray(2)
    private val workers = Executors.newFixedThreadPool(2) { r -> Thread(r, "aios-rtmp-relay").apply { isDaemon = true } }
    private val watchdog = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "aios-rtmp-deadline").apply { isDaemon = true } }

    fun open(destination: String): Connection {
        val uri = URI(destination)
        val tls = uri.scheme == "rtmps"
        val port = if (uri.port > 0) uri.port else if (tls) 443 else 1935
        try {
            check(!closed) { "STREAM_STOPPED" }
            val raw = Socket().also { remote = it }
            raw.connect(InetSocketAddress(uri.host, port), 5000)
            raw.soTimeout = 5000
            val outgoing = if (tls) {
                (SSLSocketFactory.getDefault() as SSLSocketFactory)
                    .createSocket(raw, uri.host, port, true).let { it as SSLSocket }.also {
                        remote = it
                        it.sslParameters = it.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                        it.soTimeout = 5000
                        it.startHandshake()
                    }
            } else raw
            outgoing.soTimeout = 1000
            val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).also { listener = it; it.soTimeout = 5000 }
            check(!closed) { "STREAM_STOPPED" }
            workers.execute {
                try {
                    val incoming = server.accept().also { local = it; it.soTimeout = 1000 }
                    server.close()
                    if (closed) { incoming.close(); return@execute }
                    // librtmp's SOCKS4 option retains the original host, application and key.
                    // The relay connects only to the destination already validated above.
                    val input = DataInputStream(incoming.getInputStream())
                    val greeting = ByteArray(8); input.readFully(greeting)
                    check(greeting[0] == 4.toByte() && greeting[1] == 1.toByte()) { "INVALID_PROXY_HANDSHAKE" }
                    fun terminatedString() { repeat(1024) { if (input.readUnsignedByte() == 0) return }; error("INVALID_PROXY_HANDSHAKE") }
                    terminatedString()
                    if (greeting[4] == 0.toByte() && greeting[5] == 0.toByte() && greeting[6] == 0.toByte() && greeting[7] != 0.toByte()) terminatedString()
                    incoming.getOutputStream().write(byteArrayOf(0, 90) + greeting.copyOfRange(2, 8))
                    workers.execute { copy(outgoing, incoming, 1) }
                    copy(incoming, outgoing, 0)
                } catch (_: Exception) { closeSockets() }
            }
            watchdog.scheduleAtFixedRate({
                val now = System.nanoTime()
                if ((0..1).any { writes.get(it).let { start -> start != 0L && now - start > TimeUnit.SECONDS.toNanos(5) } }) closeSockets()
            }, 1, 1, TimeUnit.SECONDS)
            // TLS is terminated by the verified SSLSocket above; librtmp carries plain RTMP
            // inside this local tunnel. Never pass tcUrl= to rtmpdroid 1.2.1: its JNI wrapper
            // overwrites that option's length using the original URL's application offset.
            return Connection(destination.replaceFirst("rtmps:", "rtmp:"), server.localPort)
        } catch (error: Throwable) { close(); throw error }
    }

    private fun copy(input: Socket, output: Socket, direction: Int) {
        val buffer = ByteArray(32768)
        try {
            while (!closed) {
                val count = try { input.getInputStream().read(buffer) } catch (_: SocketTimeoutException) { continue }
                if (count < 0) break
                writes.set(direction, System.nanoTime())
                try { output.getOutputStream().write(buffer, 0, count) } finally { writes.set(direction, 0) }
            }
        } catch (_: Exception) { /* Closing either socket interrupts pending I/O. */ }
        finally { closeSockets() }
    }
    private fun closeSockets() {
        closed = true
        runCatching { listener?.close() }
        runCatching { local?.close() }
        runCatching { remote?.close() }
        // EOF, handshake rejection and watchdog expiry also own terminal cleanup.
        // These paths can run on an executor thread, so shutdown here never joins itself.
        watchdog.shutdownNow()
        workers.shutdownNow()
    }
    fun close() {
        closeSockets()
        workers.awaitTermination(2, TimeUnit.SECONDS)
        watchdog.awaitTermination(2, TimeUnit.SECONDS)
    }
}
