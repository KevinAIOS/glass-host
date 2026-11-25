package local.aios.glass.meta

import org.junit.Assert.*
import org.junit.Test

class FirmwareCompatibilityTest {
  @Test fun compatibleDeviceMayCapture() { FirmwareCompatibility.requireCapture(true, "COMPATIBLE") }
  @Test fun unavailableMetadataNeverOpensCamera() {
    try { FirmwareCompatibility.requireCapture(false, "COMPATIBLE"); fail("allowed") }
    catch (e: IllegalStateException) { assertEquals("NOT_CONNECTED", e.message) }
  }
  @Test fun newUnknownAndUpdateRequiredStatesBlockAllNativeCaptureEntrypoints() {
    for (value in listOf(null, "UNDEFINED", "DEVICE_UPDATE_REQUIRED", "SDK_UPDATE_REQUIRED", "future")) {
      try { FirmwareCompatibility.requireCapture(true, value); fail("allowed $value") }
      catch (e: IllegalStateException) { assertEquals("UNSUPPORTED_FIRMWARE", e.message) }
    }
  }
}
