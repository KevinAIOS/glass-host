package local.aios.glass.meta

import java.net.InetAddress
import java.io.DataInputStream
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class BoundedRtmpTransportTest {
    private fun ownedThreads() = Thread.getAllStackTraces().keys.filter {
        it.isAlive && (it.name == "aios-rtmp-relay" || it.name == "aios-rtmp-deadline")
    }.toSet()

    private fun assertReleased(before: Set<Thread>) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while ((ownedThreads() - before).isNotEmpty() && System.nanoTime() < deadline) Thread.sleep(10)
        assertTrue("relay/deadline workers must exit without an explicit second close", (ownedThreads() - before).isEmpty())
    }

    @Test fun rejectedTcpConnectionClosesAllOwnedResources() {
        val before = ownedThreads()
        val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val transport = BoundedRtmpTransport()
        try {
            try { transport.open("rtmp://127.0.0.1:$port/live"); fail("expected refusal") }
            catch (_: java.net.ConnectException) { }
            assertReleased(before)
        } finally { transport.close() }
    }

    @Test fun invalidHandshakeClosesSocketsAndWorkersWithoutWaitingForHostStop() {
        val before = ownedThreads()
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val transport = BoundedRtmpTransport()
        try {
            val target = transport.open("rtmp://127.0.0.1:${server.localPort}/live")
            server.accept().use { remote ->
                remote.soTimeout = 3000
                Socket("127.0.0.1", target.proxyPort).use { client ->
                    client.soTimeout = 3000
                    client.getOutputStream().write(ByteArray(8))
                    assertEquals(-1, client.getInputStream().read())
                    assertEquals(-1, remote.getInputStream().read())
                    assertReleased(before)
                }
            }
        } finally { transport.close(); server.close() }
    }

    @Test fun remoteEofReleasesWorkersWithoutAnExplicitHostStop() {
        val before = ownedThreads()
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val transport = BoundedRtmpTransport()
        try {
            val target = transport.open("rtmp://127.0.0.1:${server.localPort}/live")
            val remote = server.accept()
            Socket("127.0.0.1", target.proxyPort).use { client ->
                client.soTimeout = 3000
                client.getOutputStream().write(byteArrayOf(4, 1, 7, -109, 127, 0, 0, 1, 0))
                DataInputStream(client.getInputStream()).readFully(ByteArray(8))
                remote.close()
                assertEquals(-1, client.getInputStream().read())
                assertReleased(before)
            }
        } finally { transport.close(); server.close() }
    }
    @Test fun transfersBothDirectionsAndCloseInterruptsAnIdleConnection() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val executor = Executors.newSingleThreadExecutor()
        val accepted = executor.submit<Socket> { server.accept() }
        val transport = BoundedRtmpTransport()
        try {
            val original = "rtmp://127.0.0.1:${server.localPort}/live/test?token=123"
            val destination = transport.open(original)
            assertEquals(original, destination.url)
            Socket("127.0.0.1", destination.proxyPort).use { client ->
                client.soTimeout = 2000
                client.getOutputStream().write(byteArrayOf(4, 1, 7, -109, 127, 0, 0, 1, 0))
                val reply = ByteArray(8); java.io.DataInputStream(client.getInputStream()).readFully(reply)
                assertEquals(90, reply[1].toInt())
                accepted.get(2, TimeUnit.SECONDS).use { remote ->
                    remote.soTimeout = 2000
                    client.getOutputStream().write(42)
                    assertEquals(42, remote.getInputStream().read())
                    remote.getOutputStream().write(73)
                    assertEquals(73, client.getInputStream().read())
                    val started = System.nanoTime()
                    transport.close()
                    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 2500)
                    assertEquals(-1, client.getInputStream().read())
                    assertEquals(-1, remote.getInputStream().read())
                }
            }
        } finally { transport.close(); server.close(); executor.shutdownNow() }
    }
}
