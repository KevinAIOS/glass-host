package local.aios.glass.audio

/** Main-coroutine confined ownership of the A2DP-vs-SCO resource conflict.
 * Playback waits only for capture cleanup; capture retries wait for the final
 * media lease to close. This does not govern speech/VAD, camera or model work.
 */
internal class MediaPlaybackCaptureGate(
    private val drainCapture: suspend () -> Unit,
    private val resumeCapture: () -> Unit,
) {
    private var owners = 0
    val blocksCapture: Boolean get() = owners > 0

    suspend fun acquire(): AutoCloseable {
        owners++ // Block every retry before suspension while the old attempt drains.
        var closed = false
        val lease = AutoCloseable {
            if (!closed) {
                closed = true
                owners--
                if (owners == 0) resumeCapture()
            }
        }
        try {
            drainCapture()
            return lease
        } catch (error: Throwable) {
            lease.close()
            throw error
        }
    }
}
