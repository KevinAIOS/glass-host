package local.aios.glass.meta

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MetaDiscoveryRecoveryTest {
  private class Fixture {
    var bluetooth = false
    var known = false
    var otherDevice = false
    var restarts = 0
    val recovery = MetaDiscoveryRecovery({ bluetooth }, { known }, { otherDevice }) { restarts++ }
  }

  @Test fun bluetoothOffAtStartupRecoversWhenItComesBackWithoutRestartingTheApp() {
    val f = Fixture()
    assertFalse(f.recovery.recover("meta-1"))
    assertEquals(0, f.restarts)
    f.bluetooth = true
    assertTrue(f.recovery.recover("meta-1"))
    assertEquals(1, f.restarts)
    // Discovery may report asynchronously; retries leave the in-progress discovery alone.
    repeat(10) { assertFalse(f.recovery.recover("meta-1")) }
    assertEquals(1, f.restarts)
  }

  @Test fun knownDeviceAndAnotherDiscoveredDeviceKeepTheirExistingSessions() {
    val f = Fixture(); f.bluetooth = true; f.known = true
    assertFalse(f.recovery.recover("meta-1"))
    f.known = false; f.otherDevice = true
    assertFalse(f.recovery.recover("meta-1"))
    assertEquals(0, f.restarts)
  }

  @Test fun bluetoothCycleOrExplicitReconnectCanRecoverAgain() {
    val f = Fixture(); f.bluetooth = true
    assertTrue(f.recovery.recover("meta-1"))
    f.recovery.reset(); f.bluetooth = false
    assertFalse(f.recovery.recover("meta-1"))
    f.bluetooth = true
    assertTrue(f.recovery.recover("meta-1"))
    f.recovery.reset()
    assertTrue(f.recovery.recover("meta-1"))
    assertEquals(3, f.restarts)
  }

  @Test fun discoveryResultRejoinsExistingLeaseRecoveryAndStopsRetrying() = runTest {
    val f = Fixture()
    var linked = false
    var leases = 0
    val keeper = MetaLinkKeeper(backgroundScope, { linked }, { id ->
      f.recovery.recover(id)
      if (f.known) { leases++; LinkLease {} } else null
    })
    keeper.select("meta-1")
    assertFalse(keeper.reattach())
    f.bluetooth = true
    keeper.reattach() // same call made by STATE_ON receiver
    assertEquals(1, f.restarts)
    f.known = true // SDK's manifest callback reports the saved device
    advanceTimeBy(2_000); runCurrent()
    assertEquals(1, leases)
    linked = true; keeper.check()
    advanceTimeBy(120_000); runCurrent()
    assertEquals(1, f.restarts)
    assertEquals(1, leases)
  }

  @Test fun deselectionStopsRecoveryBeforeTheNextDeviceIsUsed() = runTest {
    val f = Fixture(); f.bluetooth = true
    val keeper = MetaLinkKeeper(backgroundScope, { false }, { id -> f.recovery.recover(id); null })
    keeper.select("meta-1"); keeper.reattach()
    keeper.select(null) // pause or route switch to X3
    f.recovery.reset()
    assertFalse(keeper.reattach())
    advanceTimeBy(120_000); runCurrent()
    assertEquals(1, f.restarts)
  }
}
