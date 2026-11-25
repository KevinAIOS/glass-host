package com.mentra.bluetoothsdk.utils.audio

import org.junit.Assert.*
import org.junit.Test

class PcmSegmentTimingsTest {
    @Test fun ackAndBodyObserveDistinctActualHeadThresholds() {
        val timings = PcmSegmentTimings()
        timings.mark(0, mapOf("output_id" to "ack", "isAck" to true))
        timings.mark(2400, mapOf("output_id" to "body", "isAck" to false))
        assertTrue(timings.observe(0, 100).isEmpty())
        val ack = timings.observe(1, 110).single()
        assertEquals("ack", ack["output_id"])
        assertEquals(true, ack["isAck"])
        assertTrue(timings.observe(2400, 200).isEmpty())
        val body = timings.observe(2401, 220).single()
        assertEquals("body", body["output_id"])
        assertEquals(false, body["isAck"])
        assertEquals(220L, body["segmentContentHeadAdvancedMonotonicMs"])
        assertEquals("software_playback_head_not_acoustic", body["latencyScope"])
        assertTrue(timings.observe(10000, 300).isEmpty())
    }
    @Test fun crossingSeveralThresholdsUsesObservedTimeNotInventedFrameInterpolation() {
        val timings = PcmSegmentTimings()
        timings.mark(0, mapOf("output_id" to "a"))
        timings.mark(10, mapOf("output_id" to "b"))
        val result = timings.observe(50, 100)
        assertEquals(2, result.size)
        assertTrue(result.all { it["segmentContentHeadAdvancedMonotonicMs"] == 100L })
    }
    @Test fun markerCallbacksReportObservedBasisAndAdvanceTheNextBoundary() {
        val timings = PcmSegmentTimings()
        assertNull(timings.nextContentFrame())
        timings.mark(0, mapOf("output_id" to "ack"))
        timings.mark(2400, mapOf("output_id" to "body"))
        assertEquals(0L, timings.nextContentFrame())
        val first = timings.observe(1, 110, "audiotrack_marker_callback").single()
        assertEquals("audiotrack_marker_callback", first["headObservationBasis"])
        assertEquals(2400L, timings.nextContentFrame())
        timings.observe(2401, 220, "audiotrack_marker_callback")
        assertNull(timings.nextContentFrame())
    }
    @Test fun copiesMetadataAndBoundsPendingMarkers() {
        val timings = PcmSegmentTimings()
        val fields = mutableMapOf<String, Any>("output_id" to "original")
        timings.mark(0, fields)
        fields["output_id"] = "changed"
        assertEquals("original", timings.observe(1, 5).single()["output_id"])
        for (i in 1..200) timings.mark(i.toLong(), mapOf("index" to i))
        assertEquals(128, timings.observe(300, 500).size)
    }
}
