package local.aios.glass.speech

import org.junit.Assert.*
import org.junit.Test

class D21AudioOriginTest {
    @Test fun queuedAndAsyncFinalKeepsUtteranceOriginAcrossReconnect() {
        val old=D21AudioOrigin("A0:6B:4A:38:FF:33",12)
        var current=old
        val capturedFinalOrigin=current
        val dispatched=D21AudioOrigin.attach(mapOf("type" to "partial"),current)
        current=D21AudioOrigin(old.address,13)
        val lateFinal=D21AudioOrigin.attach(mapOf("type" to "final"),capturedFinalOrigin)
        assertEquals(12L,dispatched["audioGeneration"])
        assertEquals(12L,lateFinal["audioGeneration"])
        assertNotEquals(current.generation,lateFinal["audioGeneration"])
        assertNotEquals(old,current) // Causes the production PCM worker's source-transition reset.
    }
    @Test fun legacyFinalIsNeverRelabelledAsTheCurrentX3Source() {
        val legacyOrigin:D21AudioOrigin?=null
        val fields=D21AudioOrigin.attach(mapOf("type" to "final"),legacyOrigin)
        assertFalse(fields.containsKey("audioTargetAddress"))
        assertFalse(fields.containsKey("audioGeneration"))
    }
}
