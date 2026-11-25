package local.aios.glass.meta

/** Fail closed on unknown/new SDK compatibility states. Version strings are opaque identifiers. */
internal object FirmwareCompatibility {
  fun requireCapture(available: Boolean, compatibility: String?) {
    check(available) { "NOT_CONNECTED" }
    check(compatibility == "COMPATIBLE") { "UNSUPPORTED_FIRMWARE" }
  }
}
