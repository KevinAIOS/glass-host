package local.aios.glass

import com.facebook.react.interfaces.TaskInterface
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AiosHostRecoveryTest {
    private class StartupTask : TaskInterface<Void> {
        var complete = false
        var fault = false
        var cancelled = false
        var failure: Exception? = null
        override fun isCompleted() = complete
        override fun isFaulted() = fault
        override fun isCancelled() = cancelled
        override fun getError() = failure
        override fun getResult(): Void? = null
        override fun waitForCompletion() { error("Test must not wait") }
        override fun waitForCompletion(duration: Long, timeUnit: TimeUnit): Boolean = error("Test must not wait")
    }

    @Test fun `only successful late completion can repair timeout state`() {
        val task = StartupTask()
        assertFalse(AiosHostRecovery.completedSuccessfully(null))
        assertFalse(AiosHostRecovery.completedSuccessfully(task))
        task.complete = true
        assertTrue(AiosHostRecovery.completedSuccessfully(task))
        task.cancelled = true
        assertFalse(AiosHostRecovery.completedSuccessfully(task))
        task.cancelled = false
        task.fault = true
        assertFalse(AiosHostRecovery.completedSuccessfully(task))
        task.fault = false
        task.failure = IllegalStateException("bundle failed")
        assertFalse(AiosHostRecovery.completedSuccessfully(task))
    }
}
