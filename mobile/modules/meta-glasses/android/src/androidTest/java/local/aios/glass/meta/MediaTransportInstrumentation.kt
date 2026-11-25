package local.aios.glass.meta

import android.app.Activity
import android.app.Instrumentation
import android.os.Bundle
import android.os.SystemClock
import kotlinx.coroutines.*
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** Real phone codecs and network transports, synthetic I420 input; never opens a camera or microphone. */
class MediaTransportInstrumentation : Instrumentation() {
    private lateinit var args: Bundle
    override fun onCreate(arguments: Bundle) { args = arguments; start() }
    override fun onStart() {
        val result = Bundle()
        try {
            runBlocking {
                val seconds = args.getString("seconds", "12").toInt().coerceIn(1, 1200)
                val url = args.getString("destination")
                val id = "synthetic-${UUID.randomUUID()}"
                val options = MediaOptions.parse(mapOf("kind" to if (url == null) "recording" else "stream",
                    "destination" to url, "captureAudio" to false, "maxDurationMs" to (seconds + 30) * 1000))
                val session = MetaMediaSession(context, "synthetic-media-test", id, options, "synthetic-I420") {}
                val feedVideo = AtomicBoolean(true)
                val feedHeartbeat = AtomicBoolean(true)
                val producer = launch(Dispatchers.Default) {
                    var index = 0
                    while (isActive) {
                        val bytes = ByteArray(504 * 896 * 3 / 2) { 128.toByte() }
                        bytes.fill((32 + index++ % 160).toByte(), 0, 504 * 896)
                        if (feedVideo.get()) session.video(bytes, 504, 896, SystemClock.elapsedRealtimeNanos() / 1000)
                        if (feedHeartbeat.get()) session.keepalive()
                        delay(42)
                    }
                }
                try {
                    session.start()
                    sendStatus(1, Bundle().apply { putString("state", JSONObject(session.snapshot()).toString()) })
                    val fault = args.getString("fault")
                    if (fault != null) {
                        require(fault == "video" || fault == "heartbeat")
                        delay(1500)
                        if (fault == "video") feedVideo.set(false) else feedHeartbeat.set(false)
                        val failure = runCatching { withTimeout(40_000) { session.done.await() } }.exceptionOrNull()
                        val expected = if (fault == "video") "VIDEO_SOURCE_TIMEOUT" else "MEDIA_KEEPALIVE_TIMEOUT"
                        check(failure?.message == expected) { "Expected $expected, got $failure" }
                        check(session.snapshot()["state"] == "failed")
                        check(!java.io.File(context.filesDir, "aios-meta-capture/$id.mp4").exists())
                        result.putString("expectedFailure", expected)
                        result.putString("media", JSONObject(session.snapshot()).toString())
                    } else {
                        delay(seconds * 1000L)
                        val stopped = session.stop(args.getString("cancel") == "true")
                        result.putString("media", JSONObject(stopped).toString())
                        check((stopped["frames"] as Number).toLong() > 0) { "NO_ENCODED_FRAMES" }
                        if (args.getString("cancel") == "true") {
                            check(stopped["state"] == "cancelled" && stopped["uri"] == null)
                            check(!java.io.File(context.filesDir, "aios-meta-capture/$id.mp4").exists()) { "CANCELLED_FILE_RETAINED" }
                        }
                    }
                } finally {
                    producer.cancelAndJoin()
                    runCatching { session.stop(true) }
                    delay(250)
                    val relayThreads = Thread.getAllStackTraces().keys.count { it.isAlive && it.name.startsWith("aios-rtmp-") }
                    result.putInt("relayThreadsAfterStop", relayThreads)
                    check(relayThreads == 0) { "RELAY_THREAD_LEAK" }
                }
            }
            result.putString("source", "synthetic-I420, no camera or microphone")
            finish(Activity.RESULT_OK, result)
        } catch (error: Throwable) {
            result.putString("error", error.stackTraceToString())
            finish(Activity.RESULT_CANCELED, result)
        }
    }
}
