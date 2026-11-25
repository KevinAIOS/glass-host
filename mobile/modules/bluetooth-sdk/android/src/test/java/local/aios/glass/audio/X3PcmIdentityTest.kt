package local.aios.glass.audio

import com.mentra.bluetoothsdk.MicPcmEvent
import org.junit.Assert.*
import org.junit.Test

class X3PcmIdentityTest {
    private fun body() = mapOf<String,Any>("pcm" to byteArrayOf(1,2),"sampleRate" to 16000,"channels" to 1,
        "bitsPerSample" to 16,"encoding" to "pcm_s16le","voiceActivityDetectionEnabled" to false)
    @Test fun strictIdentitySurvivesTypedNativeEventNormalization() {
        val event=MicPcmEvent(body()+mapOf("audioTargetAddress" to "A0:6B:4A:38:FF:33","audioGeneration" to 12L))
        assertEquals("A0:6B:4A:38:FF:33",event.toMap()["audioTargetAddress"])
        assertEquals(12L,event.toMap()["audioGeneration"])
        assertArrayEquals(byteArrayOf(1,2),event.pcm)
    }
    @Test fun legacyPayloadDoesNotGainAnX3Identity() {
        val event=MicPcmEvent(body())
        assertFalse(event.toMap().containsKey("audioTargetAddress"))
        assertFalse(event.toMap().containsKey("audioGeneration"))
        assertEquals(16000,event.sampleRate)
    }
}
