package local.aios.glass.speech

import org.junit.Assert.*
import org.junit.Test

class D21RuntimeTraceBindingsTest {
    @Test fun immutableSegmentIdentitySurvivesNextSegment() {
        val bindings = D21RuntimeTraceBindings()
        assertTrue(bindings.setSpeech("play", "ack1", "r", "s", true))
        val ack = bindings.speechTrace("play")
        assertTrue(bindings.setSpeech("play", "body1", "r", "s", false))
        assertEquals("ack1", ack["output_id"])
        assertEquals(true, ack["isAck"])
        assertEquals("body1", bindings.speechTrace("play")["output_id"])
        assertFalse(ack.containsKey("token"))
    }
    @Test fun inputBindingIsExactAndRejectsConflictingRun() {
        val bindings = D21RuntimeTraceBindings()
        assertTrue(bindings.bindInput("voice_2_1", "s", "r"))
        assertTrue(bindings.bindInput("voice_2_1", "s", "r"))
        assertFalse(bindings.bindInput("voice_2_1", "s", "other"))
        assertEquals("r", bindings.inputTrace("voice_2_1")["run_id"])
        assertTrue(bindings.inputTrace("voice_2_2").isEmpty())
    }
    @Test fun boundedAndPrivate() {
        val bindings = D21RuntimeTraceBindings(2)
        for (i in 1..3) {
            assertTrue(bindings.setSpeech("play$i", "out$i", "r", "s", false))
            assertTrue(bindings.bindInput("voice_2_$i", "s", "r$i"))
        }
        assertTrue(bindings.speechTrace("play1").isEmpty())
        assertTrue(bindings.inputTrace("voice_2_1").isEmpty())
        assertFalse(bindings.setSpeech("play", "sk-sensitive", "r", "s", false))
        assertFalse(bindings.bindInput("arbitrary", "s", "r"))
        assertFalse(bindings.setSpeech("play", "out", "https://secret", "s", false))
    }
    @Test fun frameBindingIsExactAndClearedWithAccount() {
        val bindings = D21RuntimeTraceBindings()
        assertTrue(bindings.bindFrame("frame1", "s", "r"))
        assertTrue(bindings.bindFrame("frame1", "s", "other"))
        assertTrue(bindings.frameTraces("frame2").isEmpty())
        assertEquals(listOf("r", "other"), bindings.frameTraces("frame1").map { it["run_id"] })
        bindings.clear()
        assertTrue(bindings.frameTraces("frame1").isEmpty())
    }
    @Test fun clearInvalidatesOldCallbacksAndAllBindings() {
        val bindings = D21RuntimeTraceBindings()
        bindings.setSpeech("play", "out", "r", "s", false)
        bindings.bindInput("voice_2_1", "s", "r")
        val old = bindings.speechTrace("play")
        assertTrue(bindings.current(old))
        bindings.clear()
        assertFalse(bindings.current(old))
        assertTrue(bindings.inputTrace("voice_2_1").isEmpty())
        assertTrue(bindings.speechTrace("play").isEmpty())
        bindings.setSpeech("play", "out2", "r2", "s2", false)
        assertTrue(bindings.current(bindings.speechTrace("play")))
        assertFalse(bindings.current(old))
    }
}
