package local.aios.glass.meta

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class CameraSessionLifecycleTest {
  @Test fun datStopStartsRecoveryImmediatelyWithoutWaitingForCapture() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); var current: Any? = old
    val calls = mutableListOf<String>()
    val recovery = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {true}, {calls.add("close"); current = null}, {calls.add("open"); current = Any()})
    }
    recovery.join()
    assertEquals(listOf("close", "open"), calls)
    assertEquals(0L, testScheduler.currentTime)
  }

  @Test fun oldCaptureFailureCannotCloseSessionOpenedByRecovery() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); var current: Any? = old
    val opening = CompletableDeferred<Unit>()
    val recover = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {true}, {current = null}, {opening.await(); current = Any()})
    }
    var closedRecovered = false
    val failedCapture = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.ifCurrent(old, {current}) {closedRecovered = true; current = null}
    }
    assertFalse(failedCapture.isCompleted)
    opening.complete(Unit); recover.join(); failedCapture.join()
    assertFalse(closedRecovered)
    assertNotNull(current)
  }

  @Test fun duplicateStoppedEventsReplaceOneSessionOnly() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); var current: Any? = old; var opens = 0
    repeat(2) { lifecycle.replace(old, {current}, {true}, {current = null}, {opens++; current = Any()}) }
    assertEquals(1, opens)
  }

  @Test fun explicitStopDuringCloseNeverReopens() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); var current: Any? = old; var live = true; var opens = 0
    val closing = CompletableDeferred<Unit>()
    val recover = async(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {live}, {closing.await(); current = null}, {opens++; current = Any()})
    }
    live = false; closing.complete(Unit)
    assertFalse(recover.await())
    assertEquals(0, opens)
  }

  @Test fun cancelledRecoveryNeverReopensEvenIfCloseReturns() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); var current: Any? = old; var opens = 0
    val closing = CompletableDeferred<Unit>()
    val recover = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {true}, {closing.await(); current = null}, {opens++; current = Any()})
    }
    recover.cancel(); closing.complete(Unit); recover.join()
    assertEquals(0, opens)
  }
  @Test fun backgroundKeepsOnlyTheAuthorizedContinuousActivityCamera() {
    assertTrue(keepAuthorizedCameraOnBackground(true, "aios.perception.bus", true))
    assertFalse(keepAuthorizedCameraOnBackground(false, "one-shot-look", true))
    assertFalse(keepAuthorizedCameraOnBackground(true, null, true))
    assertFalse(keepAuthorizedCameraOnBackground(true, "aios.perception.bus", false))
  }

  @Test fun captureWaitingForRecoveryLockReusesRecoveredSessionWithoutSecondOpen() = runTest {
    val lifecycle = CameraSessionLifecycle()
    val old = Any(); val recovered = Any(); var current: Any? = old
    val opening = CompletableDeferred<Unit>()
    val recovery = launch(start = CoroutineStart.UNDISPATCHED) {
      lifecycle.replace(old, {current}, {true}, {current = null}, {opening.await(); current = recovered})
    }
    var creates = 0
    // Ordinary capture sees null while DAT recovery owns the lifecycle lock.
    assertNull(current)
    val capture = async(start = CoroutineStart.UNDISPATCHED) {
      runCatching {
        lifecycle.openOrReuse({current}) {
          creates++
          check(current == null) { "CAMERA_BUSY" }
          Any().also { current = it }
        }
      }
    }
    assertFalse(capture.isCompleted)
    opening.complete(Unit); recovery.join()
    val result = capture.await()
    assertTrue("queued capture must reuse recovered session: ${result.exceptionOrNull()}", result.isSuccess)
    assertSame(recovered, result.getOrThrow())
    assertEquals(0, creates)
  }

}
