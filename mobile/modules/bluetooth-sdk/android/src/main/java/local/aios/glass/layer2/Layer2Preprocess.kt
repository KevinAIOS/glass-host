package local.aios.glass.layer2

import kotlin.math.ceil

/**
 * Layer-2 image preprocessing, pure Kotlin so it runs in JVM unit tests:
 * short side bilinear to [size], then a [size]×[size] center crop — the same
 * as the research bench (torchvision Resize(size) + CenterCrop(size) on PIL).
 *
 * Resampling reproduces Pillow's 8-bit BILINEAR resize exactly (triangle
 * filter widened by the downscale factor, 22-bit fixed-point coefficients,
 * horizontal pass then vertical pass, each rounded to 8 bits). Rounding rules
 * follow torchvision: new long side = int(long × size / short), crop offset =
 * round((long − size) / 2) with Python's half-to-even rounding.
 *
 * Input and output are packed ARGB ints (alpha ignored; output alpha 255).
 */
object Layer2Preprocess {
    private const val PRECISION_BITS = 32 - 8 - 2

    /** Output size of the resize step, before cropping. */
    fun resizedSize(width: Int, height: Int, size: Int): Pair<Int, Int> =
        if (width <= height) size to (height.toLong() * size / width).toInt()
        else (width.toLong() * size / height).toInt() to size

    fun shortSideCenterCrop(argb: IntArray, width: Int, height: Int, size: Int): IntArray {
        require(width > 0 && height > 0 && size > 0 && argb.size >= width * height) { "LAYER2_PIXELS_INVALID" }
        val (nw, nh) = resizedSize(width, height, size)
        require(nw >= size && nh >= size) { "LAYER2_PIXELS_INVALID" }
        val resized = if (nw == width && nh == height) argb else resample(argb, width, height, nw, nh)
        val left = Math.rint((nw - size) / 2.0).toInt()
        val top = Math.rint((nh - size) / 2.0).toInt()
        val out = IntArray(size * size)
        for (y in 0 until size) {
            val row = (top + y) * nw + left
            for (x in 0 until size) out[y * size + x] = resized[row + x] or (0xFF shl 24)
        }
        return out
    }

    private class Coefficients(val ksize: Int, val bounds: IntArray, val weights: IntArray)

    /** Pillow precompute_coeffs + normalize_coeffs_8bpc for the bilinear filter. */
    private fun coefficients(inSize: Int, outSize: Int): Coefficients {
        val scale = inSize.toDouble() / outSize
        val filterScale = if (scale < 1.0) 1.0 else scale
        val support = 1.0 * filterScale
        val ksize = ceil(support).toInt() * 2 + 1
        val bounds = IntArray(outSize * 2)
        val weights = IntArray(outSize * ksize)
        val k = DoubleArray(ksize)
        val ss = 1.0 / filterScale
        for (xx in 0 until outSize) {
            val center = (xx + 0.5) * scale
            var xmin = (center - support + 0.5).toInt()
            if (xmin < 0) xmin = 0
            var xmax = (center + support + 0.5).toInt()
            if (xmax > inSize) xmax = inSize
            xmax -= xmin
            var ww = 0.0
            for (x in 0 until ksize) k[x] = 0.0
            for (x in 0 until xmax) {
                var t = (x + xmin - center + 0.5) * ss
                if (t < 0) t = -t
                val w = if (t < 1.0) 1.0 - t else 0.0
                k[x] = w
                ww += w
            }
            for (x in 0 until xmax) if (ww != 0.0) k[x] /= ww
            for (x in 0 until ksize) {
                val v = k[x] * (1 shl PRECISION_BITS)
                weights[xx * ksize + x] = if (v < 0) (-0.5 + v).toInt() else (0.5 + v).toInt()
            }
            bounds[xx * 2] = xmin
            bounds[xx * 2 + 1] = xmax
        }
        return Coefficients(ksize, bounds, weights)
    }

    private fun clip8(value: Int): Int {
        val shifted = value shr PRECISION_BITS
        return if (shifted < 0) 0 else if (shifted > 255) 255 else shifted
    }

    private fun resample(src: IntArray, width: Int, height: Int, outWidth: Int, outHeight: Int): IntArray {
        val needHorizontal = outWidth != width
        val needVertical = outHeight != height
        val horizontal = coefficients(width, outWidth)
        val vertical = coefficients(height, outHeight)
        val first = vertical.bounds[0]
        val last = vertical.bounds[outHeight * 2 - 2] + vertical.bounds[outHeight * 2 - 1]
        var image = src
        var imageWidth = width
        var rowOffset = 0
        if (needHorizontal) {
            val rows = last - first
            val temp = IntArray(outWidth * rows)
            val half = 1 shl (PRECISION_BITS - 1)
            for (y in 0 until rows) {
                val srcRow = (y + first) * width
                for (xx in 0 until outWidth) {
                    val xmin = horizontal.bounds[xx * 2]
                    val xmax = horizontal.bounds[xx * 2 + 1]
                    val base = xx * horizontal.ksize
                    var r = half; var g = half; var b = half
                    for (x in 0 until xmax) {
                        val p = src[srcRow + xmin + x]
                        val w = horizontal.weights[base + x]
                        r += ((p shr 16) and 255) * w
                        g += ((p shr 8) and 255) * w
                        b += (p and 255) * w
                    }
                    temp[y * outWidth + xx] = (clip8(r) shl 16) or (clip8(g) shl 8) or clip8(b)
                }
            }
            image = temp
            imageWidth = outWidth
            rowOffset = first
        }
        if (!needVertical) {
            // Pillow only crops rows when the vertical pass is skipped (box covers all rows here).
            return if (rowOffset == 0 && image.size == outWidth * outHeight) image
            else image.copyOfRange(0, outWidth * outHeight)
        }
        val out = IntArray(outWidth * outHeight)
        val half = 1 shl (PRECISION_BITS - 1)
        for (yy in 0 until outHeight) {
            val ymin = vertical.bounds[yy * 2] - rowOffset
            val ymax = vertical.bounds[yy * 2 + 1]
            val base = yy * vertical.ksize
            for (xx in 0 until outWidth) {
                var r = half; var g = half; var b = half
                for (y in 0 until ymax) {
                    val p = image[(ymin + y) * imageWidth + xx]
                    val w = vertical.weights[base + y]
                    r += ((p shr 16) and 255) * w
                    g += ((p shr 8) and 255) * w
                    b += (p and 255) * w
                }
                out[yy * outWidth + xx] = (clip8(r) shl 16) or (clip8(g) shl 8) or clip8(b)
            }
        }
        return out
    }
}
