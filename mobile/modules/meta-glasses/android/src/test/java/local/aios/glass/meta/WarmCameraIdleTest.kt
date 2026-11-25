package local.aios.glass.meta

import com.meta.wearable.dat.camera.types.StreamState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WarmCameraIdleTest {
  @Test fun staysWarmUntilTheIdleTimeThenCloses() {
    assertEquals(WarmIdle.WAIT, warmIdleDecision(29_000, WARM_IDLE_MS, inputActive = false, worn = true))
    assertEquals(WarmIdle.IDLE, warmIdleDecision(30_000, WARM_IDLE_MS, inputActive = false, worn = true))
  }

  @Test fun glassesMicrophoneRecordingPostponesTheCloseUpToTheHoldLimit() {
    assertEquals(WarmIdle.WAIT, warmIdleDecision(31_000, WARM_IDLE_MS, inputActive = true, worn = true))
    assertEquals(WarmIdle.WAIT, warmIdleDecision(WARM_HOLD_MAX_MS - 1, WARM_IDLE_MS, inputActive = true, worn = true))
    assertEquals(WarmIdle.HOLD_LIMIT, warmIdleDecision(WARM_HOLD_MAX_MS, WARM_IDLE_MS, inputActive = true, worn = true))
    // Input stopping during the hold lets the session close at the next check.
    assertEquals(WarmIdle.IDLE, warmIdleDecision(60_000, WARM_IDLE_MS, inputActive = false, worn = true))
  }

  @Test fun takingTheGlassesOffClosesAtOnceEvenWhileListening() {
    assertEquals(WarmIdle.NOT_WORN, warmIdleDecision(1_000, WARM_IDLE_MS, inputActive = true, worn = false))
  }

  @Test fun onlyAStartingOrStreamingSessionIsKeptWarm() {
    assertTrue(StreamState.STREAMING in WARM_STREAM_STATES)
    assertTrue(StreamState.STARTING in WARM_STREAM_STATES)
    for (broken in listOf(StreamState.STOPPING, StreamState.STOPPED, StreamState.CLOSED, StreamState.PAUSED))
      assertFalse(broken in WARM_STREAM_STATES)
  }
}
