package local.aios.glass.meta

/** Recover DAT's empty discovery after it started with Bluetooth off. */
internal class MetaDiscoveryRecovery(
  private val bluetoothReady: () -> Boolean,
  private val deviceKnown: (String) -> Boolean,
  private val hasDevices: () -> Boolean,
  private val restart: () -> Unit,
) {
  private var attempted: String? = null

  fun reset() { attempted = null }

  fun recover(id: String): Boolean {
    // Existing handles (including disconnected ones) belong to the normal lease
    // recovery. Do not restart discovery under another discovered Meta device.
    if (!bluetoothReady() || deviceKnown(id) || hasDevices() || attempted == id) return false
    // ACDC discovery is asynchronous. Lease retries must not keep restarting it
    // before it reports devices. Bluetooth changes or explicit reconnect retry it.
    attempted = id
    restart()
    return true
  }
}
