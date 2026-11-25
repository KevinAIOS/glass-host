package local.aios.glass.speech

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import java.io.File
import kotlin.math.abs

/** Bounded, local-only frame comparison for the Host's single shared camera sampler. */
object D21FrameDifference {
    private var previous: IntArray? = null
    @Synchronized fun reset() { previous = null }
    @Synchronized fun measure(context: Context, uri: String): Double {
        val parsed = Uri.parse(uri)
        require(parsed.scheme == "file" && parsed.authority.isNullOrEmpty()) { "FRAME_URI_MUST_BE_LOCAL" }
        val file = File(parsed.path ?: error("FRAME_PATH_REQUIRED")).canonicalFile
        val root = File(context.filesDir, "aios-media/assets").canonicalFile
        // Same owner-pinned transient directory already accepted by Layer2Engine.
        val x3Root = File(context.cacheDir, "aios-x3-look").canonicalFile
        require((file.parentFile == root || file.parentFile == x3Root) && file.extension.lowercase() in setOf("jpg", "jpeg", "png")) { "FRAME_PATH_NOT_AUTHORIZED" }
        require(file.isFile && file.length() in 1..20_000_000) { "FRAME_FILE_INVALID" }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        require(bounds.outWidth in 1..16384 && bounds.outHeight in 1..16384) { "FRAME_DIMENSIONS_INVALID" }
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 128) sample *= 2
        val bitmap = BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: error("FRAME_DECODE_FAILED")
        val small = Bitmap.createScaledBitmap(bitmap, 32, 32, true)
        try {
            val pixels = IntArray(1024)
            small.getPixels(pixels, 0, 32, 0, 0, 32, 32)
            for (i in pixels.indices) {
                val p = pixels[i]
                pixels[i] = (((p shr 16) and 255) * 77 + ((p shr 8) and 255) * 150 + (p and 255) * 29) shr 8
            }
            val before = previous
            val difference = if (before == null) 1.0 else pixels.indices.sumOf { abs(pixels[it] - before[it]) }.toDouble() / (1024 * 255)
            previous = pixels
            return difference.coerceIn(0.0, 1.0)
        } finally {
            if (small !== bitmap) small.recycle()
            bitmap.recycle()
        }
    }
}
