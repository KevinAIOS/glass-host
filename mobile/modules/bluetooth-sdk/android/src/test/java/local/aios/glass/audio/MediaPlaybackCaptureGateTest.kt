package local.aios.glass.audio

import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test

class MediaPlaybackCaptureGateTest {
    @Test fun playbackWaitsForCaptureCleanupAndBlocksRetriesBeforeWaiting() = runBlocking {
        val drained = CompletableDeferred<Unit>()
        var resumed = 0
        val gate = MediaPlaybackCaptureGate({ drained.await() }, { resumed++ })
        val acquisition = async(start = CoroutineStart.UNDISPATCHED) { gate.acquire() }
        assertTrue(gate.blocksCapture)
        assertFalse(acquisition.isCompleted)
        drained.complete(Unit)
        val lease = acquisition.await()
        assertTrue(gate.blocksCapture)
        assertEquals(0, resumed)
        lease.close()
        assertFalse(gate.blocksCapture)
        assertEquals(1, resumed)
    }

    @Test fun cancelledDrainReleasesOwnershipAndAllowsCaptureAgain() = runBlocking {
        var resumed = 0
        val gate = MediaPlaybackCaptureGate({ awaitCancellation() }, { resumed++ })
        val acquisition = launch(start = CoroutineStart.UNDISPATCHED) { gate.acquire() }
        assertTrue(gate.blocksCapture)
        acquisition.cancelAndJoin()
        assertFalse(gate.blocksCapture)
        assertEquals(1, resumed)
    }

    @Test fun replacementPlaybackCannotResumeCaptureWhileAnotherOwnsOutput() = runBlocking {
        var resumed = 0
        val gate = MediaPlaybackCaptureGate({}, { resumed++ })
        val first = gate.acquire()
        val second = gate.acquire()
        first.close()
        first.close() // Old playback cleanup must be idempotent.
        assertTrue(gate.blocksCapture)
        assertEquals(0, resumed)
        second.close()
        assertFalse(gate.blocksCapture)
        assertEquals(1, resumed)
    }

    @Test fun failedDrainDoesNotLeakLease() = runBlocking {
        var resumed = 0
        val gate = MediaPlaybackCaptureGate({ error("capture drain timeout") }, { resumed++ })
        try { gate.acquire(); fail("must fail") } catch (_: IllegalStateException) { }
        assertFalse(gate.blocksCapture)
        assertEquals(1, resumed)
    }
}
