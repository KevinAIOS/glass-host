package local.aios.glass.meta

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class ConfirmedCameraRecoveryTest {
  @Test fun healthyStreamAndTemporaryMissingServiceNeverAuthorizeRecovery() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    assertNull(gate.observe(1, CameraRecoverySignal.DEVICE_STARTED))
    assertNull(gate.observe(1, CameraRecoverySignal.STREAM_STARTING))
    assertNull(gate.observe(1, CameraRecoverySignal.TEMPORARY_SERVICE_MISSING))
    assertNull(gate.observe(1, CameraRecoverySignal.STREAMING))
    assertTrue(gate.validFrame(1))
    assertNull(gate.observe(1, CameraRecoverySignal.FRAME_WAIT_EXPIRED))
    assertFalse(gate.claim(1, CameraFrameUnavailable("CAMERA_NO_FIRST_FRAME")))
    assertFalse(gate.claim(1, CameraFrameUnavailable("SERVICE_NOT_FOUND")))
  }

  @Test fun initialStoppedOrClosedStatesDoNotProveAnUnexpectedStop() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    assertNull(gate.observe(1, CameraRecoverySignal.STREAM_STOPPED))
    assertNull(gate.observe(1, CameraRecoverySignal.STREAM_CLOSED))
    assertNull(gate.observe(1, CameraRecoverySignal.DEVICE_STOPPED))
    assertNull(gate.observe(1, CameraRecoverySignal.STREAM_STARTING))
    assertNull(gate.observe(1, CameraRecoverySignal.FRAME_WAIT_EXPIRED))
  }

  @Test fun sdkCriticalErrorAuthorizesExactlyOneRecovery() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    val failure = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    assertEquals(CameraRecoveryProof.SDK_CRITICAL_ERROR, failure.proof)
    assertTrue(gate.claim(1, failure))
    assertFalse(gate.claim(1, failure))
    assertFalse(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }

  @Test fun startedStreamStoppedOrClosedAndStartedParentStoppedProvideTerminalProof() {
    val cases = listOf(
      Triple(CameraRecoverySignal.STREAM_STARTING, CameraRecoverySignal.STREAM_STOPPED,
        CameraRecoveryProof.STREAM_STOPPED_AFTER_START),
      Triple(CameraRecoverySignal.STREAM_STARTED, CameraRecoverySignal.STREAM_CLOSED,
        CameraRecoveryProof.STREAM_CLOSED_AFTER_START),
      Triple(CameraRecoverySignal.STREAMING, CameraRecoverySignal.STREAM_STOPPED,
        CameraRecoveryProof.STREAM_STOPPED_AFTER_START),
      Triple(CameraRecoverySignal.DEVICE_STARTED, CameraRecoverySignal.DEVICE_STOPPED,
        CameraRecoveryProof.DEVICE_STOPPED_AFTER_START),
    )
    cases.forEach { (started, stopped, expected) ->
      val gate = ConfirmedCameraRecovery()
      gate.begin(1)
      assertNull(gate.observe(1, started))
      val failure = gate.observe(1, stopped)!!
      assertEquals(expected, failure.proof)
      assertTrue(gate.claim(1, failure))
    }
  }

  @Test fun duplicateTerminalCallbacksShareOneRecoveryBudget() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    gate.observe(1, CameraRecoverySignal.DEVICE_STARTED)
    gate.observe(1, CameraRecoverySignal.STREAMING)
    val failure = gate.observe(1, CameraRecoverySignal.STREAM_STOPPED)!!
    val duplicate = gate.observe(1, CameraRecoverySignal.DEVICE_STOPPED)!!
    assertSame(failure, duplicate)
    assertTrue(gate.claim(1, failure))
    assertFalse(gate.claim(1, duplicate))
  }

  @Test fun failedReplacementDoesNotLoopEvenIfItReachesStreaming() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    assertTrue(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
    gate.begin(2)
    gate.observe(2, CameraRecoverySignal.DEVICE_STARTED)
    gate.observe(2, CameraRecoverySignal.STREAMING)
    assertFalse(gate.claim(2, gate.observe(2, CameraRecoverySignal.STREAM_STOPPED)!!))
    assertFalse(gate.claim(2, gate.observe(2, CameraRecoverySignal.DEVICE_STOPPED)!!))
  }

  @Test fun validNewFrameAllowsOneRecoveryForTheNextIndependentIncident() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    assertTrue(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
    gate.begin(2)
    gate.observe(2, CameraRecoverySignal.STREAMING)
    assertTrue(gate.validFrame(2))
    val failure = gate.observe(2, CameraRecoverySignal.STREAM_CLOSED)!!
    assertTrue(gate.claim(2, failure))
    assertFalse(gate.claim(2, failure))
  }

  @Test fun oldFrameAndOldTerminalCallbackCannotRearmOrConsumeTheNewBudget() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    val old = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    assertTrue(gate.claim(1, old))
    gate.begin(2)
    assertFalse(gate.validFrame(1))
    assertNull(gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR))
    assertFalse(gate.claim(2, old))
    assertFalse(gate.claim(1, old))
    assertFalse(gate.claim(2, gate.observe(2, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
    gate.validFrame(2)
    assertTrue(gate.claim(2, gate.observe(2, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }

  @Test fun validFrameBeforeQueuedRecoveryInvalidatesItsOldProof() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    val obsolete = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    gate.validFrame(1)
    assertFalse(gate.claim(1, obsolete))
  }

  @Test fun explicitStopDiscardsOldCallbacksAndNextOwnerGetsOneBudget() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    val old = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    assertTrue(gate.claim(1, old))
    gate.cancel()
    assertNull(gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR))
    assertFalse(gate.validFrame(1))
    assertFalse(gate.claim(1, old))
    gate.begin(2)
    val next = gate.observe(2, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    assertTrue(gate.claim(2, next))
  }

  @Test fun permissionOrResourceErrorBeforeTerminalStopBlocksRecovery() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    gate.observe(1, CameraRecoverySignal.STREAMING)
    gate.block(1)
    val stopped = gate.observe(1, CameraRecoverySignal.STREAM_STOPPED)!!
    assertFalse(gate.claim(1, stopped))
    assertFalse(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }

  @Test fun stopBeforePermissionErrorWaitsForPendingErrorAndDoesNotRecover() = runTest {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    gate.observe(1, CameraRecoverySignal.STREAMING)
    val stopped = gate.observe(1, CameraRecoverySignal.STREAM_STOPPED)!!
    val queued = async(start = CoroutineStart.UNDISPATCHED) {
      delay(CAMERA_TERMINAL_CONFIRM_MS)
      gate.claim(1, stopped)
    }
    delay(100)
    gate.block(1)
    assertFalse(queued.await())
    assertEquals(CAMERA_TERMINAL_CONFIRM_MS, testScheduler.currentTime)
  }

  @Test fun freshRawFrameDuringConfirmationCancelsQueuedProofWithoutConsumingBudget() = runTest {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    gate.observe(1, CameraRecoverySignal.STREAMING)
    val stopped = gate.observe(1, CameraRecoverySignal.STREAM_STOPPED)!!
    val queued = async(start = CoroutineStart.UNDISPATCHED) {
      delay(CAMERA_TERMINAL_CONFIRM_MS)
      gate.claim(1, stopped)
    }
    delay(100)
    assertTrue(gate.validFrame(1))
    assertFalse(queued.await())
    val nextIncident = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    assertTrue(gate.claim(1, nextIncident))
  }

  @Test fun oldGenerationResourceErrorCannotBlockAHealthyReplacement() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    assertTrue(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
    gate.begin(2)
    gate.validFrame(2)
    gate.block(1)
    assertTrue(gate.claim(2, gate.observe(2, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }

  @Test fun explicitCancellationDuringConfirmationCannotRestartOldOrNewOwner() = runTest {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    val stopped = gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!
    val queued = async(start = CoroutineStart.UNDISPATCHED) {
      delay(CAMERA_TERMINAL_CONFIRM_MS)
      gate.claim(1, stopped)
    }
    delay(100)
    gate.cancel()
    gate.begin(2)
    assertFalse(queued.await())
    assertTrue(gate.claim(2, gate.observe(2, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }

  @Test fun blockedFailureCanOnlyResumeAfterActualNewRawFrame() {
    val gate = ConfirmedCameraRecovery()
    gate.begin(1)
    gate.observe(1, CameraRecoverySignal.STREAMING)
    gate.block(1)
    val failure = gate.observe(1, CameraRecoverySignal.STREAM_STOPPED)!!
    gate.observe(1, CameraRecoverySignal.STREAMING)
    assertFalse(gate.claim(1, failure))
    gate.validFrame(1)
    assertFalse(gate.claim(1, failure))
    assertTrue(gate.claim(1, gate.observe(1, CameraRecoverySignal.SDK_CRITICAL_ERROR)!!))
  }
}
