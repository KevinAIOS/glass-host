package local.aios.glass.meta

import com.meta.wearable.dat.camera.types.AudioCodec
import com.meta.wearable.dat.camera.types.AudioSampleRate
import com.meta.wearable.dat.camera.types.StreamConfiguration
import com.meta.wearable.dat.camera.types.VideoQuality
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MetaStreamAudioTest {
  @Test fun offByDefaultKeepsTheExistingVideoOnlyStream() {
    val config = MetaStreamAudio.configuration(false)
    assertNull(config.audioCodec)
    assertEquals(StreamConfiguration(videoQuality = VideoQuality.MEDIUM, frameRate = SEEING_FPS, compressVideo = false), config)
  }

  @Test fun onAddsSixteenKilohertzMonoPcmWithoutChangingVideo() {
    val config = MetaStreamAudio.configuration(true)
    assertEquals(AudioCodec.PCM(AudioSampleRate.RATE_16000, 1), config.audioCodec)
    assertEquals(VideoQuality.MEDIUM, config.videoQuality)
    assertEquals(SEEING_FPS, config.frameRate)
    assertEquals(false, config.compressVideo)
  }

  @Test fun explicitProbeRatesChangeOnlyTheVideoFrameRate() {
    for (fps in listOf(2, 7, 15)) {
      val videoOnly = MetaStreamAudio.configuration(false, fps)
      assertNull(videoOnly.audioCodec)
      assertEquals(VideoQuality.MEDIUM, videoOnly.videoQuality)
      assertEquals(false, videoOnly.compressVideo)
      assertEquals(fps, videoOnly.frameRate)
      val withAudio = MetaStreamAudio.configuration(true, fps)
      assertEquals(AudioCodec.PCM(AudioSampleRate.RATE_16000, 1), withAudio.audioCodec)
      assertEquals(VideoQuality.MEDIUM, withAudio.videoQuality)
      assertEquals(false, withAudio.compressVideo)
      assertEquals(fps, withAudio.frameRate)
    }
  }

  @Test fun encodedDiagnosticsChangeOnlyTheExplicitCompressionFlag() {
    for (audio in listOf(false, true)) {
      val decoded = MetaStreamAudio.configuration(audio, 2)
      val encoded = MetaStreamAudio.configuration(audio, 2, compressVideo = true)
      assertEquals(decoded.audioCodec, encoded.audioCodec)
      assertEquals(decoded.videoQuality, encoded.videoQuality)
      assertEquals(decoded.frameRate, encoded.frameRate)
      assertEquals(true, encoded.compressVideo)
      assertEquals(false, decoded.compressVideo)
    }
  }
}
