package local.aios.glass.meta
import org.junit.Assert.*
import org.junit.Test
class MediaOptionsTest {
  @Test fun defaultsAreBoundedAndSilentUnlessAudioRequested() {
    val o = MediaOptions.parse(emptyMap())
    assertEquals(1200000, o.maxDurationMs); assertFalse(o.audio); assertEquals(24, o.fps)
  }
  @Test fun acceptsAllIndependentTransports() {
    for (url in listOf("rtmp://localhost/live/test", "rtmps://localhost/live/test", "srt://localhost:8890?streamid=publish:test", "https://localhost/test/whip")) {
      assertEquals(url, MediaOptions.parse(mapOf("kind" to "stream", "destination" to url)).destination)
    }
  }
  @Test fun longerExplicitSessionGetsBoundedCapacityWithoutOverridingCallerLimit() {
    assertEquals(256L * 1024 * 1024, MediaOptions.parse(emptyMap()).maxBytes)
    val long = mapOf<String, Any?>("maxDurationMs" to 1800000)
    assertEquals(512L * 1024 * 1024, MediaOptions.parse(long).maxBytes)
    assertEquals(8L * 1024 * 1024, MediaOptions.parse(long + ("maxBytes" to 8 * 1024 * 1024)).maxBytes)
    assertThrows(Exception::class.java) { MediaOptions.parse(long + ("maxBytes" to 513 * 1024 * 1024)) }
  }
  @Test fun rejectsUnimplementedSettingsAndUnsafeDestinations() {
    for (v in listOf(mapOf("fps" to 60), mapOf("width" to 1920), mapOf("fps" to "24"), mapOf("maxDurationMs" to -1), mapOf("authToken" to "a\nb"), mapOf("kind" to "stream", "destination" to "https://api.mentra.gl/whip"), mapOf("kind" to "stream", "destination" to "file:///tmp/x"))) {
      assertThrows(Exception::class.java) { MediaOptions.parse(v) }
    }
  }
}
