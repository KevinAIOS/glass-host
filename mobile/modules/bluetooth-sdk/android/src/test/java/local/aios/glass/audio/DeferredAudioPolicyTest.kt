package local.aios.glass.audio

import com.mentra.bluetoothsdk.stt.DeferredAudioPolicy
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class DeferredAudioPolicyTest {
    @Test fun startupAndDisableNeverLoadModelAndFirstAudioStillProcesses() {
        var created = 0; var processed = 0; var released = 0
        val policy = DeferredAudioPolicy(create = { created++; Any() }, release = { released++ })
        policy.ifInitialized { fail("not loaded") }; assertEquals(0, created)
        repeat(2) { policy.use { processed++ } }
        assertEquals(1, created); assertEquals(2, processed)
        policy.close(); policy.close(); policy.use { fail("closed") }
        assertEquals(1, released); assertEquals(1, created)
    }
    @Test fun closingBeforeUseDoesNotCreateResource() {
        val policy = DeferredAudioPolicy<Any>(create = { fail("created after close"); null }, release = { fail("released") })
        policy.close(); policy.use { fail("processed") }
    }
    @Test fun unavailableModelIsNotRetriedOnEveryAudioFrame() {
        var attempts = 0
        val policy = DeferredAudioPolicy<Any>(create = { attempts++; null }, release = {})
        repeat(100) { policy.use { fail("no model") } }
        assertEquals(1, attempts)
    }
    @Test fun closeCannotReleaseModelDuringPcmProcessing() {
        val entered = CountDownLatch(1); val finish = CountDownLatch(1); val released = CountDownLatch(1)
        val policy = DeferredAudioPolicy(create = { Any() }, release = { released.countDown() })
        val audio = thread { policy.use { entered.countDown(); check(finish.await(5, TimeUnit.SECONDS)) } }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val closer = thread { policy.close() }
        assertFalse(released.await(100, TimeUnit.MILLISECONDS))
        finish.countDown(); audio.join(5000); closer.join(5000)
        assertEquals(0L, released.count); assertFalse(audio.isAlive); assertFalse(closer.isAlive)
    }
}
