package local.aios.glass.meta

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class FreshVideoFrameTest {
  @Test fun collectorEndCannotEraseConfirmedFailureAndAValidatedFrameCanResume() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    val failure = ConfirmedCameraFailure(1, CameraRecoveryProof.SDK_CRITICAL_ERROR, "CAMERA_SDK_CRITICAL_ERROR")
    frames.fail(failure)
    frames.fail(CameraFrameUnavailable("CAMERA_STREAM_ENDED"))
    assertSame(failure, frames.confirmedFailure())
    frames.resumed()
    frames.offer("sdk recovered", testScheduler.currentTime)
    assertNull(frames.confirmedFailure())
    assertEquals("sdk recovered", frames.awaitWithOneRestart(true) { error("unexpected restart") }.value)
  }
  @Test fun sequentialSnapshotsRequireDistinctFrames() = runTest {
    val frames = FreshVideoFrame<String>({ 100 })
    frames.offer("first", 100)
    assertEquals(1L, frames.awaitWithOneRestart { error("unexpected restart") }.sequence)
    val next = async(start = CoroutineStart.UNDISPATCHED) { frames.awaitWithOneRestart { error("unexpected restart") } }
    assertFalse(next.isCompleted)
    frames.offer("second", 100)
    assertEquals(2L, next.await().sequence)
  }
  @Test fun freshFrameReturnsWithoutWaitingForAnotherFrame() = runTest {
    val frames = FreshVideoFrame<String>({ 100 })
    frames.offer("latest", 80)
    assertEquals("latest", frames.awaitFresh().value)
  }
  @Test fun frozenOrSlowlyDecodedFrameIsNotSavedAsCurrent() = runTest {
    var now = 2_000L
    val frames = FreshVideoFrame<String>({ now })
    frames.offer("stale", 800)   // older than the 1 s limit a 2 fps stream allows
    val photo = async(start = CoroutineStart.UNDISPATCHED) { frames.awaitFresh() }
    assertFalse(photo.isCompleted)
    now = 2_100
    frames.offer("new", now)
    assertEquals("new", photo.await().value)
  }
  @Test fun closedSessionCannotSupplyPreviousFrame() = runTest {
    val frames = FreshVideoFrame<String>({ 100 })
    frames.offer("old session", 100)
    frames.clear()
    val photo = async(start = CoroutineStart.UNDISPATCHED) { frames.awaitFresh() }
    assertFalse(photo.isCompleted)
    frames.offer("new session", 100)
    assertEquals(2L, photo.await().sequence)
  }
  @Test fun futureTimestampCannotPassFreshnessCheck() = runTest {
    val frames = FreshVideoFrame<String>({ 100 })
    frames.offer("invalid", 200)
    val photo = async(start = CoroutineStart.UNDISPATCHED) { frames.awaitFresh() }
    assertFalse(photo.isCompleted)
    photo.cancel()
  }
  @Test fun slowStartupTimesOutWithoutRestartAndLaterFrameRemainsUsable() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Missing video frame accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_NOT_STREAMING", expected.message)
    }
    assertEquals(15_000L, testScheduler.currentTime)
    assertEquals(0, restarts)
    assertFalse(frames.failed())
    frames.offer("late frame from same stream", testScheduler.currentTime)
    assertEquals("late frame from same stream", frames.awaitWithOneRestart { restarts++ }.value)
    assertEquals(0, restarts)
  }
  @Test fun confirmedFailureAllowsOneRestartButMissingReplacementFrameStillFails() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.SDK_CRITICAL_ERROR, "CAMERA_SDK_CRITICAL_ERROR"))
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++; frames.clear() }
      fail("Missing video frame accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_NO_FRAME_AFTER_RESTART", expected.message)
      assertEquals(1, restarts)
    }
  }

  @Test fun collectorFailureWakesPendingCaptureWithoutRestartingTheCamera() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    var restarts = 0
    val receiverFailure = CameraFrameUnavailable("CAMERA_FRAME_RECEIVER_FAILED")
    val request = async {
      try {
        frames.awaitWithOneRestart { restarts++ }
        fail("Broken receiver accepted")
        null
      } catch (expected: CameraFrameUnavailable) {
        expected
      }
    }
    testScheduler.runCurrent()
    frames.fail(receiverFailure)
    assertSame(receiverFailure, request.await())
    assertEquals(0L, testScheduler.currentTime)
    assertEquals(0, restarts)
  }

  @Test fun temporaryServiceNotFoundWithoutTerminalProofDoesNotRestart() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    val recovery = ConfirmedCameraRecovery()
    recovery.begin(1)
    recovery.observe(1, CameraRecoverySignal.STREAM_STARTING)
    var restarts = 0
    val request = async(start = CoroutineStart.UNDISPATCHED) {
      frames.awaitWithOneRestart { restarts++ }
    }
    assertNull(recovery.observe(1, CameraRecoverySignal.TEMPORARY_SERVICE_MISSING))
    testScheduler.advanceTimeBy(800); testScheduler.runCurrent()
    assertFalse(request.isCompleted)
    assertEquals(0, restarts)
    assertFalse(frames.failed())
    frames.offer("service restored in same stream", testScheduler.currentTime)
    assertEquals("service restored in same stream", request.await().value)
    assertEquals(0, restarts)
  }

  @Test fun ordinaryServiceNotFoundErrorIsPropagatedWithoutRestart() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    val temporary = CameraFrameUnavailable("SERVICE_NOT_FOUND")
    frames.fail(temporary)
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Unconfirmed service error accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertSame(temporary, expected)
    }
    assertEquals(0L, testScheduler.currentTime)
    assertEquals(0, restarts)
  }

  @Test fun unconfirmedStoppedMessageCannotAuthorizeRestart() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    val unconfirmed = CameraFrameUnavailable("CAMERA_STREAM_STOPPED")
    frames.fail(unconfirmed)
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Unconfirmed stop accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertSame(unconfirmed, expected)
    }
    assertEquals(0, restarts)
  }

  @Test fun confirmedSdkCriticalFailureRestartsOnceAndUsesOnlyTheReplacementFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.offer("old stream", 0)
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.SDK_CRITICAL_ERROR, "CAMERA_SDK_CRITICAL_ERROR"))
    var restarts = 0
    var reason = ""
    val result = frames.awaitWithOneRestart {
      reason = it
      restarts++
      frames.clear()
      frames.offer("replacement stream", testScheduler.currentTime)
    }
    assertEquals("replacement stream", result.value)
    assertEquals(2L, result.sequence)
    assertEquals("CAMERA_SDK_CRITICAL_ERROR", reason)
    assertEquals(1, restarts)
    assertEquals(0L, testScheduler.currentTime)
  }

  @Test fun stoppedStreamCannotDeliverItsCachedFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.offer("old", 0)
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.STREAM_STOPPED_AFTER_START, "CAMERA_STREAM_STOPPED"))
    var restarts = 0
    val result = frames.awaitWithOneRestart {
      restarts++
      frames.clear()
      frames.offer("reopened", testScheduler.currentTime)
    }
    assertEquals("reopened", result.value)
    assertEquals(1, restarts)
  }

  @Test fun repeatedStreamFailureHasOneRetryAndPreservesTerminalCause() = runTest {
    val frames = FreshVideoFrame<String>({ 0 })
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.STREAM_STOPPED_AFTER_START, "CAMERA_STREAM_STOPPED"))
    var restarts = 0
    try {
      frames.awaitWithOneRestart {
        restarts++
        frames.clear()
        frames.fail(ConfirmedCameraFailure(2, CameraRecoveryProof.STREAM_CLOSED_AFTER_START, "CAMERA_STREAM_CLOSED"))
      }
      fail("Failed stream accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_STREAM_CLOSED", expected.message)
      assertEquals(1, restarts)
    }
  }

  @Test fun parentDeadlineDuringRecoveryRemainsCancellation() = runTest {
    val frames = FreshVideoFrame<String>({ 0 })
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.STREAM_STOPPED_AFTER_START, "CAMERA_STREAM_STOPPED"))
    var restarts = 0
    try {
      withTimeout(100) {
        frames.awaitWithOneRestart { restarts++; delay(200) }
      }
      fail("Deadline ignored")
    } catch (expected: kotlinx.coroutines.TimeoutCancellationException) {
      assertEquals(1, restarts)
    }
  }
  @Test fun userCancellationDoesNotStartAnotherSession() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    var restarts = 0
    val request = async(start = CoroutineStart.UNDISPATCHED) {
      frames.awaitWithOneRestart { restarts++ }
    }
    request.cancel()
    request.join()
    assertEquals(0, restarts)
  }

  @Test fun failedReportsABrokenStreamUntilCleared() {
    val frames = FreshVideoFrame<String>({ 100 })
    assertFalse(frames.failed())
    frames.fail(CameraFrameUnavailable("CAMERA_STREAM_ENDED"))
    assertTrue(frames.failed())
    frames.clear()
    assertFalse(frames.failed())
  }

  // 10-08 18:42: under HFP, STREAMING came at 29.6 s and the first frame at 38.0 s; frames were sparse after.

  @Test fun firstFrameIsAwaitedUpToTwentySecondsAfterStreaming() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    var restarts = 0
    val request = async { frames.awaitWithOneRestart { restarts++ } }
    testScheduler.advanceTimeBy(5_000); testScheduler.runCurrent()
    frames.streaming(testScheduler.currentTime)
    testScheduler.advanceTimeBy(19_000); testScheduler.runCurrent()
    assertFalse(request.isCompleted)
    frames.offer("late first frame", testScheduler.currentTime)
    assertEquals("late first frame", request.await().value)
    assertEquals(0, restarts)
  }

  @Test fun streamingWithoutAnyFrameTimesOutWithoutRestartAndAcceptsALaterFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Missing first frame accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_NO_FIRST_FRAME", expected.message)
    }
    assertEquals(20_000L, testScheduler.currentTime)
    assertEquals(0, restarts)
    assertFalse(frames.failed())
    frames.offer("late first frame", testScheduler.currentTime)
    assertEquals("late first frame", frames.awaitWithOneRestart { restarts++ }.value)
    assertEquals(0, restarts)
  }

  @Test fun recentFrameIsUsedInsteadOfRestartingASparseStream() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    frames.offer("only frame", 0)
    assertEquals("only frame", frames.awaitWithOneRestart { error("unexpected restart") }.value)
    testScheduler.advanceTimeBy(2_500); testScheduler.runCurrent()
    val again = frames.awaitWithOneRestart { error("unexpected restart") }
    assertEquals("only frame", again.value)
    // It first gave a newer frame two seconds to arrive.
    assertEquals(4_500L, testScheduler.currentTime)
  }

  @Test fun newerFrameArrivingWhileWaitingIsPreferredOverTheRecentOne() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.offer("old", 0)
    frames.awaitWithOneRestart { error("unexpected restart") }
    val request = async { frames.awaitWithOneRestart { error("unexpected restart") } }
    testScheduler.advanceTimeBy(1_000); testScheduler.runCurrent()
    frames.offer("new", testScheduler.currentTime)
    assertEquals("new", request.await().value)
  }

  @Test fun undeliveredButNotFreshFrameIsUsedWhenNothingNewerComes() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    testScheduler.advanceTimeBy(3_000)
    frames.offer("three seconds old", 0)
    val frame = frames.awaitWithOneRestart { error("unexpected restart") }
    assertEquals("three seconds old", frame.value)
    assertEquals(5_000L, testScheduler.currentTime)
  }

  @Test fun sparseFrameWithinTheSilenceLimitAvoidsARestart() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    frames.offer("first", 0)
    frames.awaitWithOneRestart { error("unexpected restart") }
    testScheduler.advanceTimeBy(6_000)  // the delivered frame is now too old to reuse
    val request = async { frames.awaitWithOneRestart { error("unexpected restart") } }
    testScheduler.advanceTimeBy(6_000); testScheduler.runCurrent()
    assertFalse(request.isCompleted)
    frames.offer("sparse", testScheduler.currentTime)
    assertEquals("sparse", request.await().value)
  }

  @Test fun silentStreamingSessionTimesOutWithoutRestartAndAcceptsALaterFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    frames.offer("first", 0)
    frames.awaitWithOneRestart { error("unexpected restart") }
    testScheduler.advanceTimeBy(6_000)
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Silent stream accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_STREAM_SILENT", expected.message)
    }
    assertEquals(15_000L, testScheduler.currentTime)
    assertEquals(0, restarts)
    assertFalse(frames.failed())
    frames.offer("late frame from same stream", testScheduler.currentTime)
    assertEquals("late frame from same stream", frames.awaitWithOneRestart { restarts++ }.value)
    assertEquals(0, restarts)
  }

  @Test fun sessionThatNeverStreamsTimesOutAfterFifteenSecondsWithoutRestart() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Session that never streams accepted")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_NOT_STREAMING", expected.message)
    }
    assertEquals(15_000L, testScheduler.currentTime)
    assertEquals(0, restarts)
  }

  @Test fun stoppedStreamStillRestartsAtOnceEvenWithARecentFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    frames.offer("recent", 0)
    frames.fail(ConfirmedCameraFailure(1, CameraRecoveryProof.STREAM_STOPPED_AFTER_START, "CAMERA_STREAM_STOPPED"))
    var reason = ""
    val result = frames.awaitWithOneRestart { reason = it; frames.clear(); frames.offer("reopened", testScheduler.currentTime) }
    assertEquals("reopened", result.value)
    assertEquals("CAMERA_STREAM_STOPPED", reason)
    assertEquals(0L, testScheduler.currentTime)
  }

  @Test fun streamingMarkIsResetWithTheSession() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.streaming(0)
    frames.clear()
    testScheduler.advanceTimeBy(10_000)
    var restarts = 0
    try {
      frames.awaitWithOneRestart { restarts++ }
      fail("Old STREAMING mark supplied a new frame")
    } catch (expected: CameraFrameUnavailable) {
      assertEquals("CAMERA_NOT_STREAMING", expected.message)
    }
    // Not 20 s after the old session's STREAMING: the new request waits for its own session.
    assertEquals(25_000L, testScheduler.currentTime)
    assertEquals(0, restarts)
  }
  @Test fun currentLookSnapshotReusesFreshDeliveredFrameWithoutTwoSecondWait() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.offer("current", 0)
    frames.awaitWithOneRestart { error("unexpected restart") }
    testScheduler.advanceTimeBy(900)
    assertEquals("current", frames.awaitWithOneRestart(true) { error("unexpected restart") }.value)
    assertEquals(900L, testScheduler.currentTime)
  }

  @Test fun currentLookSnapshotOlderThanOneSecondWaitsForNextRunningStreamFrame() = runTest {
    val frames = FreshVideoFrame<String>({ testScheduler.currentTime })
    frames.offer("old", 0)
    frames.awaitWithOneRestart { error("unexpected restart") }
    testScheduler.advanceTimeBy(1001)
    val request = async(start = CoroutineStart.UNDISPATCHED) { frames.awaitWithOneRestart(true) { error("unexpected restart") } }
    assertFalse(request.isCompleted)
    testScheduler.advanceTimeBy(299)
    frames.offer("next", testScheduler.currentTime)
    assertEquals("next", request.await().value)
    assertEquals(1300L, testScheduler.currentTime)
  }

}
