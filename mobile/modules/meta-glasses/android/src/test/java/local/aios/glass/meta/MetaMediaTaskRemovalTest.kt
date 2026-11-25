package local.aios.glass.meta

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MetaMediaTaskRemovalTest {
    @Test fun `AIOS task removal preserves active media`() {
        assertFalse(MetaMediaService.stopCaptureOnTaskRemoved("local.aios.glass"))
    }
    @Test fun `other hosts retain stop on task removal`() {
        assertTrue(MetaMediaService.stopCaptureOnTaskRemoved("com.mentra.app"))
        assertTrue(MetaMediaService.stopCaptureOnTaskRemoved("local.aios.reference"))
    }
}
