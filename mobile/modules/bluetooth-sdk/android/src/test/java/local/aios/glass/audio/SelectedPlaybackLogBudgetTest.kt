package local.aios.glass.audio

import org.junit.Assert.*
import org.junit.Test

class SelectedPlaybackLogBudgetTest {
    @Test fun boundedUnderExistingTwentyMillisecondPolling() {
        val budget = SelectedPlaybackLogBudget()
        val accepted = (0L..60000L step 20).filter { budget.sample(it) }
        assertEquals(listOf(0L, 500L, 1000L, 1500L, 2000L, 2500L, 3000L, 3500L), accepted)
    }
    @Test fun eachPlaybackHasIndependentBudgetAndClockRegressionDoesNotFlood() {
        val first = SelectedPlaybackLogBudget()
        assertTrue(first.sample(1000))
        assertFalse(first.sample(900))
        assertFalse(first.sample(1499))
        assertTrue(first.sample(1500))
        assertTrue(SelectedPlaybackLogBudget().sample(1500))
    }
}
