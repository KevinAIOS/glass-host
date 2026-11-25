package local.aios.glass.meta

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest

class ColdSnapshotFpsProbeTest {
  @Test fun unarmedSnapshotKeepsTheDefaultRate() {
    val probe = ColdSnapshotFpsProbe()
    assertEquals(2, probe.take(true, "aios.glass.host", false))
    assertNull(probe.pending())
  }

  @Test fun productionColdSnapshotUses24WhileExplicitDebugOverrideStillWins() {
    val probe = ColdSnapshotFpsProbe()
    assertEquals(24, probe.take(false, "aios.glass.host", false, COLD_SNAPSHOT_FPS))
    assertEquals(24, probe.take(true, "aios.glass.host", false, COLD_SNAPSHOT_FPS))
    probe.set(2)
    assertEquals(2, probe.take(true, "aios.glass.host", false, COLD_SNAPSHOT_FPS))
    assertNull(probe.pending())
    assertEquals(24, probe.take(true, "aios.glass.host", false, COLD_SNAPSHOT_FPS))
  }

  @Test fun continuousPerceptionNeverGetsTheColdSnapshotRateOrConsumesTheOverride() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(7)
    assertEquals(2, probe.take(true, "aios.glass.host", true, COLD_SNAPSHOT_FPS))
    assertEquals(7, probe.pending())
  }

  @Test fun eachAllowedRateAppliesToOneEligibleColdSnapshotOnly() {
    for (fps in listOf(2, 7, 15)) {
      val probe = ColdSnapshotFpsProbe()
      probe.set(fps)
      assertEquals(fps, probe.pending())
      assertEquals(fps, probe.take(true, "aios.glass.host", false))
      assertNull(probe.pending())
      assertEquals(2, probe.take(true, "aios.glass.host", false))
    }
  }

  @Test fun invalidRateIsRejectedWithoutReplacingThePendingProbe() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(7)
    for (fps in listOf(-1, 0, 1, 3, 14, 24, 30, Int.MAX_VALUE)) {
      try { probe.set(fps); fail("accepted invalid rate $fps") }
      catch (_: IllegalArgumentException) { /* rejected */ }
      assertEquals(7, probe.pending())
    }
  }

  @Test fun releaseCaptureDoesNotApplyOrConsumeTheDebugProbe() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(15)
    assertEquals(2, probe.take(false, "aios.glass.host", false))
    assertEquals(15, probe.pending())
  }

  @Test fun perceptionAndOtherOwnersCannotConsumeTheHostProbe() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(7)
    for (owner in listOf("aios.perception.bus", "aios.runtime.look", "another-app", "")) {
      assertEquals(2, probe.take(true, owner, false))
      assertEquals(7, probe.pending())
    }
    assertEquals(7, probe.take(true, "aios.glass.host", false))
  }

  @Test fun continuousHostCaptureDoesNotConsumeTheProbe() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(15)
    assertEquals(2, probe.take(true, "aios.glass.host", true))
    assertEquals(15, probe.pending())
    assertEquals(15, probe.take(true, "aios.glass.host", false))
  }

  @Test fun clearRestoresTheDefaultWithoutChangingOtherState() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(15)
    probe.clear()
    assertNull(probe.pending())
    assertEquals(2, probe.take(true, "aios.glass.host", false))
  }

  @Test fun aLaterExplicitSettingReplacesTheUnconsumedSetting() {
    val probe = ColdSnapshotFpsProbe()
    probe.set(7)
    probe.set(15)
    assertEquals(15, probe.take(true, "aios.glass.host", false))
    assertEquals(2, probe.take(true, "aios.glass.host", false))
  }

  @Test fun reusingAnExistingSessionDoesNotConsumeTheProbe() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val probe = ColdSnapshotFpsProbe()
    probe.set(7)
    val current = Any()
    val reused = lifecycle.openOrReuse({current}) {
      probe.take(true, "aios.glass.host", false)
      Any()
    }
    assertSame(current, reused)
    assertEquals(7, probe.pending())
  }

  @Test fun recoveryWinningTheLifecycleLockDoesNotConsumeThePendingProbe() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val probe = ColdSnapshotFpsProbe()
    probe.set(15)
    val old = Any(); val recovered = Any(); var current: Any? = old
    val opening = CompletableDeferred<Unit>()
    val recovery = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {true}, {current = null}, {opening.await(); current = recovered})
    }
    val capture = async(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.openOrReuse({current}) {
        probe.take(true, "aios.glass.host", false)
        Any().also { current = it }
      }
    }
    opening.complete(Unit)
    recovery.join()
    assertSame(recovered, capture.await())
    assertEquals(15, probe.pending())
  }
}
