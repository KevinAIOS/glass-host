package com.mentra.bluetoothsdk.utils.audio

/** Read-only segment boundaries in content-frame coordinates; never changes PCM or AudioTrack. */
internal class PcmSegmentTimings {
    private data class Marker(val frame: Long, val fields: Map<String, Any>)
    private val pending = java.util.ArrayDeque<Marker>()
    @Synchronized fun mark(contentFrame: Long, fields: Map<String, Any>) {
        if (contentFrame < 0 || fields.isEmpty()) return
        pending.addLast(Marker(contentFrame, fields.toMap()))
        while (pending.size > 128) pending.removeFirst()
    }
    @Synchronized fun nextContentFrame(): Long? = pending.peekFirst()?.frame
    @Synchronized fun observe(contentHead: Long, at: Long, basis: String = "poll_on_existing_player_work"): List<Map<String, Any>> {
        if (pending.isEmpty()) return emptyList()
        val result = mutableListOf<Map<String, Any>>()
        while (pending.isNotEmpty() && contentHead > pending.first.frame) {
            val marker = pending.removeFirst()
            result.add(marker.fields + mapOf("segmentStartContentFrame" to marker.frame,
                "segmentHeadContentFrame" to contentHead, "segmentContentHeadAdvancedMonotonicMs" to at,
                "headObservationBasis" to basis,
                "latencyScope" to "software_playback_head_not_acoustic"))
        }
        return result
    }
}
