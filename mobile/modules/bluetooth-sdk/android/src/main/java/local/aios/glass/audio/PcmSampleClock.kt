package local.aios.glass.audio

/** One AudioRecord instance. No recorder, routing, or microphone ownership changes. */
internal class PcmSampleClock(private val stream: String) {
    private var frames = 0L
    private var originMs: Double? = null
    private var lowerErrorMs = 0.0
    private var upperErrorMs = 0.0
    private var lastTimestampMs: Double? = null
    fun read(count: Int, timestampFrame: Long?, timestampMs: Double?, nowMs: Double, timestampCode: Int = if (timestampFrame == null) -3 else 0): Map<String, Any> {
        frames += count
        return certify(timestampFrame, timestampMs, nowMs, timestampCode)
    }
    /** Recheck the same read after a bounded wait; never advance sample position. */
    fun certify(timestampFrame: Long?, timestampMs: Double?, nowMs: Double, timestampCode: Int): Map<String, Any> {
        var candidateEnd: Double? = null
        if (originMs == null && timestampFrame != null && timestampFrame > 0 && timestampMs != null && timestampMs.isFinite() && timestampMs > 0) {
            val candidate = timestampMs - timestampFrame.toDouble() / 16.0
            // A HAL timestamp must not place already-read samples in the future.
            candidateEnd = candidate + frames.toDouble() / 16.0
            if (candidateEnd <= nowMs) originMs = candidate
        }
        val origin = originMs
        if (origin != null && timestampFrame != null && timestampMs != null && timestampMs.isFinite() && timestampMs > 0) {
            val error = timestampMs - (origin + timestampFrame.toDouble() / 16.0)
            lowerErrorMs = minOf(lowerErrorMs, error)
            upperErrorMs = maxOf(upperErrorMs, error)
            lastTimestampMs = timestampMs
        }
        val result = mutableMapOf<String, Any>("captureClock" to "audio_record_monotonic",
            "captureStream" to stream, "captureFrameEnd" to frames,
            "captureTimestampStatus" to "unavailable", "captureTimestampCode" to timestampCode)
        result["captureTimestampReason"] = when {
            timestampCode != 0 -> "timestamp_call_failed"
            timestampFrame == null || timestampMs == null || !timestampMs.isFinite() || timestampMs <= 0 || timestampFrame <= 0 -> "timestamp_fields_invalid"
            origin == null && candidateEnd != null && candidateEnd > nowMs -> "initial_sample_end_future"
            else -> "anchor_missing"
        }
        if (timestampFrame != null) result["captureTimestampFrame"] = timestampFrame
        if (timestampMs != null && timestampMs.isFinite()) result["captureTimestampAgeMs"] = nowMs - timestampMs
        if (candidateEnd != null && candidateEnd.isFinite()) result["captureNominalLeadMs"] = candidateEnd - nowMs
        if (origin != null) {
            val end = origin + frames.toDouble() / 16.0
            result["captureNominalLeadMs"] = end - nowMs
            result["captureTimestampReason"] = when {
                end > nowMs -> "sample_end_future"
                lastTimestampMs == null || nowMs - lastTimestampMs!! > 2000 -> "timestamp_stale"
                upperErrorMs - lowerErrorMs > 500 -> "sample_clock_drift_excess"
                else -> "ready"
            }
            // Old timestamps cannot certify an unbounded run; fail this consumer explicitly.
            if (end <= nowMs && lastTimestampMs != null && nowMs - lastTimestampMs!! <= 2000 && upperErrorMs - lowerErrorMs <= 500) {
                result["captureEndNativeMs"] = end
                result["captureTimestampStatus"] = "ready"
                result["captureLowerErrorMs"] = lowerErrorMs
                result["captureUpperErrorMs"] = upperErrorMs
            }
        }
        return result
    }
}

/** X3 only: wait for a slightly future nominal sample end without moving its clock.
 * One retry, requested delay bounded to 5 ms (less than one 20 ms capture packet); all other failures stay closed.
 */
internal fun x3SampleClockWaitMillis(metadata: Map<String, Any>): Long? {
    if (metadata["captureTimestampReason"] != "sample_end_future") return null
    val lead = (metadata["captureNominalLeadMs"] as? Number)?.toDouble() ?: return null
    return if (lead.isFinite() && lead > 0.0 && lead <= 5.0) kotlin.math.ceil(lead).toLong() else null
}
