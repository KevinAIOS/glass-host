package local.aios.glass.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class D21UtteranceWakeTest {
    @Test fun idleListens() {
        assertTrue(D21UtteranceWake().listening())
    }

    @Test fun wakeAtOnsetStopsFeedingKws() {
        val state = D21UtteranceWake()
        state.begin("可乐", tentative = false)
        assertFalse(state.listening())
        assertEquals(D21UtteranceWake.Hit.NONE, state.onKeyword("你好可乐"))
        assertEquals("可乐", state.keyword)
    }

    @Test fun tentativeHitIsCarriedByUtteranceStart() {
        val state = D21UtteranceWake()
        state.begin("", tentative = true)
        assertTrue(state.listening())
        assertEquals(D21UtteranceWake.Hit.NONE, state.onKeyword(""))
        assertEquals(D21UtteranceWake.Hit.PENDING, state.onKeyword("你好可乐"))
        assertFalse(state.listening())
        assertEquals("你好可乐", state.pending)
        assertEquals("你好可乐", state.accept())
        assertEquals(D21UtteranceWake.Hit.NONE, state.onKeyword("可乐"))
    }

    @Test fun acceptedFollowupWithoutWakeKeepsListeningAndUpgrades() {
        val state = D21UtteranceWake()
        state.begin("", tentative = true)
        assertEquals("", state.accept()) // gate accepted on text before KWS fired
        assertTrue(state.listening())
        assertEquals(D21UtteranceWake.Hit.UPGRADED, state.onKeyword("你好可乐"))
        assertEquals("你好可乐", state.keyword)
        assertFalse(state.listening())
        assertEquals(D21UtteranceWake.Hit.NONE, state.onKeyword("可乐")) // no duplicate upgrade
    }

    @Test fun announcedUnwokenUtteranceUpgradesToName() {
        val state = D21UtteranceWake()
        state.begin("", tentative = false)
        assertTrue(state.listening())
        assertEquals(D21UtteranceWake.Hit.UPGRADED, state.onKeyword("做饭"))
        assertEquals(mapOf("wake" to true, "keyword" to "做饭", "wakeKind" to "name", "wakeName" to "做饭"),
            D21UtteranceWake.fields(state.keyword))
    }

    @Test fun resetClearsForTheNextUtterance() {
        val state = D21UtteranceWake()
        state.begin("可乐", tentative = false)
        state.reset()
        assertTrue(state.listening())
        assertEquals("", state.keyword)
    }

    @Test fun wakeFields() {
        assertEquals(mapOf("wake" to false, "keyword" to "", "wakeKind" to "", "wakeName" to ""), D21UtteranceWake.fields(""))
        assertEquals(mapOf("wake" to true, "keyword" to "你好可乐", "wakeKind" to "kola", "wakeName" to ""), D21UtteranceWake.fields("你好可乐"))
    }
}
