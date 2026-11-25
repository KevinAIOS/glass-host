package local.aios.glass.speech

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE)
class D21FrameDifferencePathTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private fun jpeg(dir: File, name: String = "frame.jpg"): File {
        dir.mkdirs()
        val file = File(dir, name)
        val bitmap = Bitmap.createBitmap(32, 32, Bitmap.Config.ARGB_8888)
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        bitmap.recycle()
        return file
    }
    private fun denied(file: File) {
        val error = runCatching { D21FrameDifference.measure(context, Uri.fromFile(file).toString()) }.exceptionOrNull()
        assertEquals("FRAME_PATH_NOT_AUTHORIZED", error?.message)
    }
    @Test fun acceptsExistingAssetsAndX3TransientFrames() {
        for (dir in listOf(File(context.filesDir,"aios-media/assets"), File(context.cacheDir,"aios-x3-look"))) {
            val file = jpeg(dir)
            try {
                D21FrameDifference.reset()
                assertTrue(D21FrameDifference.measure(context,Uri.fromFile(file).toString()) in 0.0..1.0)
            } finally {file.delete()}
        }
    }
    @Test fun rejectsOtherCacheDirectoriesNestedFilesAndSymlinkEscapes() {
        val root = File(context.cacheDir,"aios-x3-look").apply {mkdirs()}
        val outside = jpeg(File(context.cacheDir,"other-captures"))
        val nested = jpeg(File(root,"nested"))
        val link = File(root,"escape.jpg")
        try {
            denied(outside); denied(nested)
            Files.createSymbolicLink(link.toPath(),outside.toPath())
            denied(link)
            denied(jpeg(root,"frame.txt"))
        } finally {link.delete();outside.delete();nested.delete();File(root,"frame.txt").delete()}
    }
}
