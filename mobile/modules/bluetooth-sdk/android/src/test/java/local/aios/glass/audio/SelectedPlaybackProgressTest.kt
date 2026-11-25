package local.aios.glass.audio

import org.junit.Assert.*
import org.junit.Test

class SelectedPlaybackProgressTest {
    @Test fun mutedStartupAndStartCallNeverProveContentPlayback() {
        val progress = SelectedPlaybackProgress()
        assertNull(progress.observe(100, 1000))
        progress.unmuted(0)
        assertNull(progress.observe(0, 1200))
        val actual = progress.observe(20, 1220)!!
        assertEquals(1220L, actual["selectedAudioProgressMonotonicMs"])
        assertEquals("media_player_position_not_acoustic", actual["latencyScope"])
        assertNull(progress.observe(40, 1240))
    }
    @Test fun requiresActualProgressBeyondUnmutePosition() {
        val progress = SelectedPlaybackProgress()
        progress.unmuted(15)
        assertNull(progress.observe(15, 100))
        assertNull(progress.observe(0, 120))
        assertNotNull(progress.observe(16, 140))
    }
}
