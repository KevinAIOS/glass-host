package local.aios.glass.speech

import org.junit.Assert.*
import org.junit.Test

class D21FrameTraceMarksTest {
    @Test fun duplicateKeepsEarliestTimeAndDoesNotRefreshEvictionOrder() {
        val marks = D21FrameTraceMarks(2)
        marks.mark("first", 100, 1)
        marks.mark("second", 200, 1)
        marks.mark("first", 300, 1)
        assertEquals(100L, marks.snapshot().first().monotonicMs)
        marks.mark("third", 400, 1)
        assertEquals(listOf("second", "third"), marks.snapshot().map { it.traceId })
    }
    @Test fun boundedFrameMarksDoNotShareTheAudioRingAndClearIndependently() {
        val marks = D21FrameTraceMarks()
        for (i in 1..300) marks.mark("frame$i", i.toLong(), 1)
        val snapshot = marks.snapshot()
        assertEquals(128, snapshot.size)
        assertEquals("frame173", snapshot.first().traceId)
        marks.clear()
        assertTrue(marks.snapshot().isEmpty())
        assertEquals(128, snapshot.size)
    }
    @Test fun allOneToManyFrameClonesFitThe384RowSnapshotBound() {
        val marks = D21FrameTraceMarks()
        val bindings = D21RuntimeTraceBindings()
        for (i in 1..128) {
            marks.mark("frame$i", i.toLong(), 1)
            bindings.bindFrame("frame1", "s", "r$i")
        }
        val frameRowCount = marks.snapshot().sumOf { maxOf(1, bindings.frameTraces(it.traceId).size) }
        assertEquals(255, frameRowCount)
        assertTrue(128 + frameRowCount <= 384)
        bindings.clear()
        assertEquals(128, marks.snapshot().sumOf { maxOf(1, bindings.frameTraces(it.traceId).size) })
    }
}
