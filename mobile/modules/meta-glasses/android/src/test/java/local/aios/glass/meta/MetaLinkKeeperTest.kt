package local.aios.glass.meta

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MetaLinkKeeperTest {
  private class Fixture(scope: TestScope) {
    var up = false
    var leases = 0
    var released = 0
    val keeper = MetaLinkKeeper(scope.backgroundScope, { up }, { leases++; LinkLease { released++ } })
  }

  @Test fun aFreshDiscoveryIsLeftToDat() = runTest {
    val f = Fixture(this)
    f.keeper.select("RB-1")
    advanceTimeBy(120_000); runCurrent()
    assertEquals(0, f.leases)
  }

  @Test fun aDroppedLinkIsLeasedAgainWithBackoffUntilItIsBack() = runTest {
    val f = Fixture(this)
    f.up = true; f.keeper.select("RB-1")
    f.up = false; f.keeper.check()                 // 18:42:44: DAT's own lease ended
    advanceTimeBy(1_999); runCurrent(); assertEquals(0, f.leases)
    advanceTimeBy(1); runCurrent(); assertEquals(1, f.leases)
    advanceTimeBy(5_000); runCurrent(); assertEquals(2, f.leases)
    assertEquals(1, f.released)                  // the stale lease is given back before the next one
    f.up = true; f.keeper.check()
    advanceTimeBy(300_000); runCurrent()
    assertEquals(2, f.leases)                     // link back: no more churn, and the working lease is kept
    assertEquals(1, f.released)
  }

  @Test fun recheckLeasesAtOnceEvenBeforeTheLinkWasSeen() = runTest {
    val f = Fixture(this)
    f.keeper.select("RB-1")
    assertTrue(f.keeper.reattach())
    assertEquals(1, f.leases)
    f.up = true
    assertTrue(f.keeper.reattach())              // already linked: nothing to redo
    assertEquals(1, f.leases)
  }

  @Test fun deselectingReleasesTheLeaseAndStopsRetrying() = runTest {
    val f = Fixture(this)
    f.up = true; f.keeper.select("RB-1")
    f.up = false; f.keeper.check()
    advanceTimeBy(2_000); runCurrent(); assertEquals(1, f.leases)
    f.keeper.select(null)
    assertEquals(1, f.released)
    advanceTimeBy(300_000); runCurrent()
    assertEquals(1, f.leases)
    assertFalse(f.keeper.reattach())
  }

  @Test fun aFailingLeaseKeepsRetrying() = runTest {
    var calls = 0
    var up = true
    val keeper = MetaLinkKeeper(backgroundScope, { up }, { calls++; throw IllegalStateException("unknown device") })
    keeper.select("RB-1")
    up = false; keeper.check()
    advanceTimeBy(2_000 + 5_000 + 15_000); runCurrent()
    assertEquals(3, calls)
  }

  @Test fun backoffCapsAtAMinute() {
    assertEquals(2_000, linkRetryDelayMs(0))
    assertEquals(60_000, linkRetryDelayMs(4))
    assertEquals(60_000, linkRetryDelayMs(40))
  }
}
