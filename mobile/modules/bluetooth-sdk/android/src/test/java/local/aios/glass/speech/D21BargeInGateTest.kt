package local.aios.glass.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class D21BargeInGateTest {
    @Test fun shortNoiseDuringPlaybackDoesNotInterrupt() {
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = true, text = "", voicedMs = 300))
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = true, text = "嗯", voicedMs = 1500))
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = true, text = "，。 ", voicedMs = 1500))
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = true, text = "等一下", voicedMs = 600))
        assertEquals("no_text", D21BargeInGate.ignoredReason("，"))
        assertEquals("noise_short", D21BargeInGate.ignoredReason("嗯"))
    }

    @Test fun wakeWordDuringPlaybackInterrupts() {
        assertEquals("wake", D21BargeInGate.accept(keyword = true, playbackActive = true, text = "", voicedMs = 100))
    }

    @Test fun clearLongSpeechDuringPlaybackInterrupts() {
        assertEquals("speech", D21BargeInGate.accept(keyword = false, playbackActive = true, text = "等一下，", voicedMs = 1000))
    }

    @Test fun followupWithoutTextIsNotSent() {
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = false, text = "", voicedMs = 2000))
        assertNull(D21BargeInGate.accept(keyword = false, playbackActive = false, text = "。", voicedMs = 2000))
        assertEquals("text", D21BargeInGate.accept(keyword = false, playbackActive = false, text = "好", voicedMs = 200))
    }

    @Test fun requestedOutputIsGuardedBeforeFirstPcm() {
        assertTrue(D21BargeInGate.outputGuarded(false, 1000, 1500))
        assertFalse(D21BargeInGate.outputGuarded(false, 1000, 1000 + D21BargeInGate.OUTPUT_REQUEST_GUARD_MS))
        assertFalse(D21BargeInGate.outputGuarded(false, 0, 1500))
        assertTrue(D21BargeInGate.outputGuarded(true, 0, 1500))
    }

    // 10-07 kola loop: the reply's own words heard back by the glasses microphone.
    private val reply = "我先继续盯着，有看到药会直接告诉你是干嘛的。"

    @Test fun echoOfTheReplyNeverStopsIt() {
        assertNull(D21BargeInGate.accept(false, true, "救主", 1200, recentSpoken = reply))
        assertNull(D21BargeInGate.accept(false, true, "救主我先继续盯着", 2000, recentSpoken = reply))
        assertNull(D21BargeInGate.accept(false, true, "救主我先继续盯着", 2000, recentSpoken = reply, final = true))
        assertNull(D21BargeInGate.accept(false, true, "我先接着盯着", 2000, recentSpoken = "我先继续盯着。", final = true))
        assertEquals("echo", D21BargeInGate.ignoredReason("救主我先继续盯着", reply))
    }

    @Test fun differentSpeechOverAReplyStillStopsIt() {
        assertNull(D21BargeInGate.accept(false, true, "这个药", 1200, recentSpoken = reply))
        assertEquals("speech", D21BargeInGate.accept(false, true, "这个药是治什么的", 1500, recentSpoken = reply))
        // A short question decides when the utterance ends.
        assertEquals("speech", D21BargeInGate.accept(false, true, "什么意思", 1200, recentSpoken = reply, final = true))
    }

    @Test fun interruptPhraseStopsAReplyImmediately() {
        assertEquals("interrupt", D21BargeInGate.accept(false, true, "停", 200, recentSpoken = reply))
        assertEquals("interrupt", D21BargeInGate.accept(false, true, "别说了", 300, recentSpoken = "别说了"))
        assertTrue(D21EchoFilter.isInterruptPhrase("好了，停下吧。"))
        assertFalse(D21EchoFilter.isInterruptPhrase("停车场在哪"))
    }

    @Test fun echoSimilarityMatchesThePhoneRule() {
        assertTrue(D21EchoFilter.similarity("救主我先继续盯着", reply) >= D21EchoFilter.SIMILARITY)
        assertTrue(D21EchoFilter.similarity("这个药是治什么的", reply) < D21EchoFilter.SIMILARITY)
        assertEquals(1.0, D21EchoFilter.similarity("我看一下", "好，我看一下。"), 0.0)
        assertEquals(0.0, D21EchoFilter.similarity("，。", reply), 0.0)
    }

    @Test fun echoMemoryForgetsEndedSpeechAfterTenSeconds() {
        var now = 1_000L
        val memory = D21EchoMemory { now }
        memory.spoke("第一句。")
        now += D21EchoFilter.RECENT_MS + 5_000
        assertEquals("第一句。", memory.recentText()) // still playing
        memory.ended()
        now += D21EchoFilter.RECENT_MS
        assertEquals("第一句。", memory.recentText())
        now += 1
        assertEquals("", memory.recentText())
    }
}
