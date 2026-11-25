package local.aios.glass.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class D21WakeOnsetTest {
    @Test fun wholeWakePhraseIsRemovedFromAKwsOpenedUtterance() {
        assertEquals("十五加二十七等于几", D21WakeWords.stripOnsetWake("你好可乐十五加二十七等于几", "你好可乐"))
        assertEquals("十五加二十七等于几", D21WakeWords.stripOnsetWake("你好，可乐，十五加二十七等于几", "你好可乐"))
        assertEquals("几点了", D21WakeWords.stripOnsetWake("可乐几点了", "可乐"))
        assertEquals("", D21WakeWords.stripOnsetWake("你好可乐", "你好可乐"))
    }

    @Test fun soundBeforeTheWakePhraseInThePreRollIsDropped() {
        assertEquals("十五加二十七", D21WakeWords.stripOnsetWake("嗯好你好可乐十五加二十七", "你好可乐"))
        assertEquals("十五加二十七", D21WakeWords.stripOnsetWake("好可乐十五加二十七", "你好可乐"))
    }

    @Test fun aWakeWordFarIntoTheTextIsContentNotTheWake() {
        assertEquals("帮我记一下明天买可乐", D21WakeWords.stripOnsetWake("帮我记一下明天买可乐", "可乐"))
        // Only the first wake phrase goes; a later 「可乐」 is part of the request.
        assertEquals("买两瓶可乐", D21WakeWords.stripOnsetWake("可乐买两瓶可乐", "可乐"))
    }

    @Test fun nameKeywordsAreStrippedLikeTheBuiltInOnes() {
        assertEquals("今天天气", D21WakeWords.stripOnsetWake("小星今天天气", "小星"))
    }

    @Test fun lonePauseAfterTheWakePhraseDoesNotEndTheTurnEarly() {
        val endpoint = D21SpeechEndpoint()
        endpoint.begin()
        endpoint.onChunk(true, 320) // anchor
        repeat(50) { endpoint.onChunk(true, 320) } // 1 s of 「你好可乐」
        repeat(60) { endpoint.onChunk(false, 320) } // 1.2 s pause
        assertNull(endpoint.decision(recognizerEndpoint = true, holdForWakeOnly = true))
        repeat(15) { endpoint.onChunk(false, 320) } // 1.5 s in total
        assertEquals(D21SpeechEndpoint.Reason.SILENCE, endpoint.decision(recognizerEndpoint = false, holdForWakeOnly = true))
    }

    @Test fun withARequestTheUsualSilenceEndpointApplies() {
        val endpoint = D21SpeechEndpoint()
        endpoint.begin()
        endpoint.onChunk(true, 320)
        repeat(50) { endpoint.onChunk(true, 320) }
        repeat(43) { endpoint.onChunk(false, 320) } // 860 ms
        assertEquals(D21SpeechEndpoint.Reason.SILENCE, endpoint.decision(recognizerEndpoint = false))
    }
}
