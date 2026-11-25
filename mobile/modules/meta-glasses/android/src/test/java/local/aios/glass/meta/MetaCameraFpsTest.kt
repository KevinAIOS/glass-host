package local.aios.glass.meta

import org.junit.Assert.assertEquals
import org.junit.Test

class MetaCameraFpsTest {
  @Test fun seeingUsesTheLowestDatRate() = assertEquals(2, SEEING_FPS)

  @Test fun recordingGetsTheLowestValidRateAtOrAboveItsRequest() {
    assertEquals(2, streamFps(1)); assertEquals(7, streamFps(5)); assertEquals(15, streamFps(15))
    assertEquals(24, streamFps(24)); assertEquals(30, streamFps(60))
  }
}
