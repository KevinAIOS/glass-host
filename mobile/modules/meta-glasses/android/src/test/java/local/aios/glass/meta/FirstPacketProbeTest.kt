package local.aios.glass.meta

import org.junit.Assert.*
import org.junit.Test

class FirstPacketProbeTest {
  private fun probe(mode: String = "encoded") =
      FirstPacketProbe(FirstPacketProbeRequest.parse("probe-1", mode, 2), 100)

  @Test fun onlyExplicitSafeIdsModesAndTwoFpsAreAccepted() {
    assertTrue(FirstPacketProbeRequest.parse("abc-123", "encoded", 2).compressed)
    assertFalse(FirstPacketProbeRequest.parse("abc-123", "decoded", 2).compressed)
    for ((id, mode, fps) in listOf(Triple(null, "encoded", 2), Triple("x\ny", "encoded", 2),
        Triple("x".repeat(65), "encoded", 2), Triple("x", "snapshot", 2), Triple("x", "encoded", 7))) {
      try { FirstPacketProbeRequest.parse(id, mode, fps); fail("invalid request accepted") }
      catch (_: IllegalArgumentException) { /* rejected without arming a user capture */ }
    }
  }

  @Test fun releaseWarmOwnerLeaseAndConcurrentWorkCannotStart() {
    assertNull(firstPacketProbeRejection(true, true, null, false, false))
    assertEquals("DEBUG_ONLY", firstPacketProbeRejection(false, true, null, false, false))
    assertEquals("CAMERA_NOT_COLD", firstPacketProbeRejection(true, false, null, false, false))
    assertEquals("CAMERA_BUSY", firstPacketProbeRejection(true, true, "aios.glass.host", false, false))
    assertEquals("CAMERA_BUSY", firstPacketProbeRejection(true, true, null, true, false))
    assertEquals("CAMERA_BUSY", firstPacketProbeRejection(true, true, null, false, true))
  }

  @Test fun codecConfigurationAndEmptyCallbacksDoNotCountAsNonConfigPackets() {
    val probe = probe()
    probe.opening(150)
    probe.callback(160, 155, 0, 0, 0, true, false, 0)
    assertNotNull(probe.firstAny)
    assertNull(probe.firstNonConfig)
    probe.callback(170, 155, 24, 0, 0, true, true, 0)
    assertEquals(170L, probe.firstConfig!!["callbackElapsedRealtimeMs"])
    assertNull(probe.firstNonConfig)
    probe.streaming(180)
    probe.callback(220, 155, 512, 504, 504, true, false, 9_000_000)
    assertEquals(160L, probe.firstAny!!["callbackElapsedRealtimeMs"])
    assertEquals(220L, probe.firstNonConfig!!["callbackElapsedRealtimeMs"])
    assertEquals(70L, probe.firstNonConfig!!["openToCallbackMs"])
    assertEquals(40L, probe.firstNonConfig!!["streamingToCallbackMs"])
    assertEquals(65L, probe.firstNonConfig!!["collectorToCallbackMs"])
    assertEquals(9_000_000L, probe.firstNonConfig!!["presentationTimeUs"])
  }

  @Test fun onlyFirstMetadataIsRetainedAndPreStreamingTimeIsUnknown() {
    val probe = probe()
    probe.opening(110)
    assertTrue(probe.callback(120, 115, 23, 640, 480, true, true, 0))
    assertFalse(probe.callback(125, 115, 24, 640, 480, true, true, 0))
    assertTrue(probe.callback(130, 115, 1024, 640, 480, true, false, 42))
    assertFalse(probe.callback(140, 115, 2048, 640, 480, true, false, 43))
    assertEquals(23, probe.firstConfig!!["payloadBytes"])
    assertEquals(1024, probe.firstNonConfig!!["payloadBytes"])
    assertNull(probe.firstNonConfig!!["streamingToCallbackMs"])
  }

  @Test fun decodedModeHasTheSameMetadataOnlyBoundaryAndDoesNotClaimAVisibleFrame() {
    val probe = probe("decoded")
    probe.opening(100)
    probe.streaming(110)
    probe.callback(150, 105, 1024, 640, 480, false, false, 123)
    val result = probe.snapshot("result", "complete", generation = 2, released = true)
    assertEquals("decoded", result["mode"])
    assertEquals(true, result["sessionReleased"])
    assertEquals(2L, result["generation"])
    assertEquals(false, probe.firstNonConfig!!["isCompressed"])
    assertFalse(result.containsKey("path"))
    assertFalse(result.containsKey("image"))
    assertTrue(probe.firstNonConfig!!.values.all { it == null || it is Number || it is Boolean })
  }

  @Test fun snapshotsAreImmutableMilestonesWithNoLaterMeasurementsAdded() {
    val probe = probe()
    val accepted = probe.snapshot("accepted", "accepted")
    probe.opening(110)
    probe.callback(150, 120, 500, 640, 480, true, false, 7)
    assertNull(accepted["firstAny"])
    assertNull(accepted["openStartedElapsedRealtimeMs"])
    assertNotNull(probe.snapshot("result", "complete")["firstNonConfig"])
  }

  @Test fun healthyStreamKeepsTheExistingLeaseRegardlessOfProbeOutcomeOrFormat() {
    for (mode in listOf("encoded", "decoded")) {
      for (status in listOf("complete", "timeout", "error", "cancelled")) {
        val probe = probe(mode)
        assertEquals(FirstPacketProbeCleanup.KEEP_WARM, firstPacketProbeCleanup(true, true, true))
        val result = probe.snapshot("result", status, generation = 7, released = false, keptWarm = true)
        assertEquals(false, result["sessionReleased"])
        assertEquals(true, result["sessionKeptWarm"])
        assertEquals(status, result["status"])
      }
    }
  }

  @Test fun missingOrConfirmedUnhealthyOwnedStreamUsesTheExistingClosePath() {
    assertEquals(FirstPacketProbeCleanup.CLOSE, firstPacketProbeCleanup(true, false, false))
    assertEquals(FirstPacketProbeCleanup.CLOSE, firstPacketProbeCleanup(true, false, true))
    assertEquals(FirstPacketProbeCleanup.CLOSE, firstPacketProbeCleanup(true, true, false))
  }

  @Test fun unrelatedSessionsAreNeverKeptOrClosedByAProbe() {
    for (hasStream in listOf(false, true)) for (healthy in listOf(false, true)) {
      assertEquals(FirstPacketProbeCleanup.LEAVE_UNRELATED, firstPacketProbeCleanup(false, hasStream, healthy))
    }
  }

  @Test fun bothProbeFormatsKeepTheirReservedOwnerUntilNaturalClose() {
    for (mode in listOf("encoded", "decoded")) {
      val owner = "debug.first-packet:$mode"
      assertEquals(owner, firstPacketProbeOwnerAfterCleanup(owner, owner, true))
      assertNotEquals("aios.glass.host", firstPacketProbeOwnerAfterCleanup(owner, owner, true))
      assertEquals("CAMERA_BUSY", firstPacketProbeRejection(true, true, owner, false, false))
      assertNull(firstPacketProbeOwnerAfterCleanup(owner, owner, false))
    }
  }

  @Test fun cleanupNeverClearsAnotherOwner() {
    for (keptWarm in listOf(false, true)) {
      assertEquals("another-owner", firstPacketProbeOwnerAfterCleanup("another-owner", "debug.first-packet:x", keptWarm))
      assertNull(firstPacketProbeOwnerAfterCleanup(null, "debug.first-packet:x", keptWarm))
    }
  }

  @Test fun timeoutTerminalCannotReturnToWaitingWhenTheFirstPacketArrivesDuringWarmLease() {
    val probe = probe()
    probe.opening(110)
    probe.callback(120, 115, 24, 640, 480, true, true, 0)
    probe.finish()
    val terminal = probe.snapshot("result", "timeout", "FIRST_PACKET_TIMEOUT", 1, false, true)
    assertTrue(probe.measurementFinished)
    assertFalse(probe.callback(500, 115, 1024, 640, 480, true, false, 999))
    probe.streaming(450)
    probe.opening(400)
    assertNull(probe.firstNonConfig)
    assertNull(probe.streamingAt)
    assertEquals(terminal, probe.snapshot("result", "timeout", "FIRST_PACKET_TIMEOUT", 1, false, true))
  }

  @Test fun completedMeasurementDoesNotAcceptLateConfigOrReplaceAnyFirstMetadata() {
    val probe = probe("decoded")
    probe.opening(110)
    probe.streaming(120)
    probe.callback(150, 115, 1024, 640, 480, false, false, 123)
    probe.finish()
    val terminal = probe.snapshot("result", "complete", generation = 1, keptWarm = true)
    assertFalse(probe.callback(200, 115, 24, 640, 480, false, true, 0))
    assertFalse(probe.callback(250, 115, 2048, 640, 480, false, false, 124))
    assertNull(probe.firstConfig)
    assertEquals(terminal, probe.snapshot("result", "complete", generation = 1, keptWarm = true))
  }
}
