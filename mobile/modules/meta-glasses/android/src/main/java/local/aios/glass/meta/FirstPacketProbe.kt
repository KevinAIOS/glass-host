package local.aios.glass.meta

/** Explicit, memory-only diagnostics. Neither this request nor its results can contain frame data. */
internal data class FirstPacketProbeRequest(val probeId: String, val mode: String) {
  val compressed: Boolean get() = mode == "encoded"
  companion object {
    fun parse(probeId: String?, mode: String?, fps: Int): FirstPacketProbeRequest {
      require(probeId != null && probeId.matches(Regex("[a-zA-Z0-9-]{1,64}"))) { "INVALID_PROBE_ID" }
      require(mode == "encoded" || mode == "decoded") { "INVALID_PROBE_MODE" }
      require(fps == 2) { "INVALID_PROBE_FPS" }
      return FirstPacketProbeRequest(probeId, mode)
    }
  }
}

internal fun firstPacketProbeRejection(debuggable: Boolean, cold: Boolean, owner: String?,
                                       continuousLease: Boolean, busy: Boolean): String? = when {
  !debuggable -> "DEBUG_ONLY"
  !cold -> "CAMERA_NOT_COLD"
  owner != null || continuousLease || busy -> "CAMERA_BUSY"
  else -> null
}

internal enum class FirstPacketProbeCleanup { KEEP_WARM, CLOSE, LEAVE_UNRELATED }

/** A probe timeout/error says nothing about the health of the underlying SDK stream. */
internal fun firstPacketProbeCleanup(owned: Boolean, hasStream: Boolean,
                                      healthy: Boolean): FirstPacketProbeCleanup = when {
  !owned -> FirstPacketProbeCleanup.LEAVE_UNRELATED
  hasStream && healthy -> FirstPacketProbeCleanup.KEEP_WARM
  else -> FirstPacketProbeCleanup.CLOSE
}

/** The reserved owner blocks ordinary raw snapshots until the existing idle timer closes the stream. */
internal fun firstPacketProbeOwnerAfterCleanup(owner: String?, probeOwner: String,
                                              keptWarm: Boolean): String? =
    if (owner == probeOwner && !keptWarm) null else owner

/** All times are phone collector entry times, never glasses exposure times or decoded-frame latency. */
internal class FirstPacketProbe(val request: FirstPacketProbeRequest, val startedAt: Long) {
  var measurementFinished = false
    private set
  var openStartedAt: Long? = null
    private set
  var streamingAt: Long? = null
    private set
  var firstAny: Map<String, Any?>? = null
    private set
  var firstConfig: Map<String, Any?>? = null
    private set
  var firstNonConfig: Map<String, Any?>? = null
    private set

  fun opening(at: Long) { if (!measurementFinished && openStartedAt == null) openStartedAt = at }
  fun streaming(at: Long) { if (!measurementFinished && streamingAt == null) streamingAt = at }
  fun finish() { measurementFinished = true }

  /** Receives scalars only: no ByteBuffer/ByteArray is retained, copied, inspected, or decoded. */
  fun callback(at: Long, collectorAt: Long, payloadBytes: Int, width: Int, height: Int,
               compressed: Boolean, codecConfig: Boolean, presentationTimeUs: Long): Boolean {
    if (measurementFinished) return false
    val first = firstAny == null || (codecConfig && firstConfig == null) ||
        (!codecConfig && payloadBytes > 0 && firstNonConfig == null)
    if (!first) return false
    val metadata = mapOf("callbackElapsedRealtimeMs" to at,
        "openToCallbackMs" to openStartedAt?.let { at - it },
        "streamingToCallbackMs" to streamingAt?.let { at - it },
        "collectorToCallbackMs" to at - collectorAt, "payloadBytes" to payloadBytes,
        "width" to width, "height" to height, "isCompressed" to compressed,
        "isCodecConfig" to codecConfig, "presentationTimeUs" to presentationTimeUs)
    if (firstAny == null) firstAny = metadata
    if (codecConfig && firstConfig == null) firstConfig = metadata
    if (!codecConfig && payloadBytes > 0 && firstNonConfig == null) firstNonConfig = metadata
    return true
  }

  fun snapshot(event: String, status: String, error: String? = null,
               generation: Long? = null, released: Boolean = false,
               keptWarm: Boolean = false): Map<String, Any?> = mapOf(
      "probeId" to request.probeId, "mode" to request.mode, "fps" to 2,
      "event" to event, "status" to status, "error" to error, "generation" to generation,
      "startedElapsedRealtimeMs" to startedAt, "openStartedElapsedRealtimeMs" to openStartedAt,
      "openToStreamingMs" to streamingAt?.let { at -> openStartedAt?.let { at - it } },
      "firstAny" to firstAny, "firstConfig" to firstConfig, "firstNonConfig" to firstNonConfig,
      "sessionReleased" to released, "sessionKeptWarm" to keptWarm)
}

internal const val FIRST_PACKET_PROBE_TIMEOUT_MS = 30_000L
