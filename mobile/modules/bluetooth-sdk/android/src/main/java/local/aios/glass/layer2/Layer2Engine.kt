package local.aios.glass.layer2

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.nio.LongBuffer
import java.nio.channels.FileChannel
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Layer 2 of the Reality Runtime: the on-phone frame ranker (MobileCLIP2-S2).
 *
 * Assets live in `assets/aios-layer2/` (image.onnx, text.onnx, tokenizer.json,
 * meta.json, population.f16). Any missing or unreadable asset makes the whole
 * layer unavailable; JS then leaves it off and the app runs as before.
 *
 * Scores follow the research bench exactly:
 *   T_c   = normalize(mean of text_emb(template.format(phrase)) over all templates and phrases)
 *   raw_c = cos(E, T_c) − cos(E, G)
 *   med_c / mad_c over the population frames, mad_c = max(MAD × mad_scale, mad_floor)
 *   z_c   = (raw_c − med_c) / mad_c
 *
 * Frames are decoded straight from the capture file (never via base64), the
 * short side resized bilinear to 256 and center-cropped to 256×256 (research
 * bench / torchvision Resize+CenterCrop, see [Layer2Preprocess]), RGB 0–1, no
 * mean/std. meta.json must declare that preprocessing, else the layer stays off.
 */
object Layer2Engine {
    private const val TAG = "AIOS_LAYER2"
    private const val DIR = "aios-layer2"
    private val REQUIRED = listOf("image.onnx", "text.onnx", "tokenizer.json", "meta.json", "population.f16")
    private const val SIZE = 256
    const val PREPROCESS = "resize_short_256_bilinear_center_crop"
    private const val MAX_STAGES = 3
    private const val TEXT_BATCH = 32

    private class Meta(
        val version: String,
        val dim: Int,
        val templates: List<String>,
        val generic: FloatArray,
        val madFloor: Float,
        val madScale: Float,
        val tiers: Map<String, Double>,
    )

    private class Loaded(
        val env: OrtEnvironment,
        val image: OrtSession,
        val tokenizer: Layer2Tokenizer,
        val meta: Meta,
        /** fp16 bits, row-major [n, dim]. */
        val population: ShortArray,
        val n: Int,
        /** cos(population_i, G), computed once. */
        val populationGeneric: FloatArray,
    )

    private class Condition(val key: String, val text: FloatArray, val med: Float, val mad: Float)

    @Volatile private var loaded: Loaded? = null
    @Volatile private var failure: String? = null
    @Volatile private var conditions: List<Condition> = emptyList()
    private val loadLock = Any()
    private val conditionLock = Any()
    private val stageLock = Any()
    private val stages = LinkedHashMap<Int, FloatArray>()
    private var nextStage = 1
    /** Text vectors by phrase list, so an unchanged condition never reloads the text tower. */
    private val textCache = HashMap<String, FloatArray>()

    /** Loads on first call. Never throws: a failure is reported as `available=false`. */
    fun status(context: Context): Map<String, Any?> {
        val ready = ensureLoaded(context)
        if (ready == null) return mapOf("available" to false, "reason" to (failure ?: "LAYER2_UNAVAILABLE"))
        return mapOf(
            "available" to true,
            "version" to ready.meta.version,
            "dim" to ready.meta.dim,
            "population" to ready.n,
            "tiers" to ready.meta.tiers,
            "conditions" to conditions.map { it.key },
        )
    }

    /**
     * `json` is `[{"key": "...", "phrases_en": ["...", ...]}, ...]`. Computes
     * T_c and the population med/mad for each condition, then swaps the whole
     * set in at once; scoring keeps using the previous set until then.
     */
    fun setConditions(context: Context, json: String): Map<String, Any?> {
        val ready = ensureLoaded(context) ?: throw IllegalStateException(failure ?: "LAYER2_UNAVAILABLE")
        synchronized(conditionLock) {
            val started = System.currentTimeMillis()
            val doc = JSONArray(json)
            val wanted = ArrayList<Pair<String, List<String>>>()
            for (i in 0 until doc.length()) {
                val item = doc.getJSONObject(i)
                val key = item.getString("key")
                val phrases = item.optJSONArray("phrases_en") ?: continue
                val list = (0 until phrases.length()).map { phrases.getString(it).trim() }.filter { it.isNotEmpty() }
                if (key.isNotEmpty() && list.isNotEmpty()) wanted.add(key to list)
            }
            val missing = wanted.map { it.second }.filter { !textCache.containsKey(cacheKey(it)) }.distinctBy { cacheKey(it) }
            if (missing.isNotEmpty()) embedConditions(context, ready, missing)
            // Drop vectors no current condition uses; a long session must not grow without bound.
            val keep = wanted.map { cacheKey(it.second) }.toSet()
            textCache.keys.retainAll(keep)
            val next = wanted.map { (key, phrases) ->
                val text = textCache[cacheKey(phrases)] ?: throw IllegalStateException("LAYER2_TEXT_MISSING")
                val (med, mad) = populationStats(ready, text)
                Condition(key, text, med, mad)
            }
            conditions = next
            return mapOf(
                "keys" to next.map { it.key },
                "stats" to next.map { mapOf("key" to it.key, "med" to it.med.toDouble(), "mad" to it.mad.toDouble()) },
                "elapsedMs" to (System.currentTimeMillis() - started).toDouble(),
            )
        }
    }

    /** Decode the capture file into a 256×256 input; returns a stage id for [score]. The file can be deleted afterwards. */
    fun stageFile(context: Context, uri: String): Int {
        ensureLoaded(context) ?: throw IllegalStateException(failure ?: "LAYER2_UNAVAILABLE")
        val pixels = decode(context, uri)
        synchronized(stageLock) {
            val id = nextStage++
            if (nextStage == Int.MAX_VALUE) nextStage = 1
            stages[id] = pixels
            while (stages.size > MAX_STAGES) stages.remove(stages.keys.first())
            return id
        }
    }

    /** Score a staged frame against the current conditions: `[{key, raw, z}]`. */
    fun score(stageId: Int): List<Map<String, Any>> {
        val ready = loaded ?: throw IllegalStateException(failure ?: "LAYER2_UNAVAILABLE")
        val pixels = synchronized(stageLock) { stages.remove(stageId) } ?: throw IllegalStateException("LAYER2_STAGE_MISSING")
        val active = conditions
        if (active.isEmpty()) return emptyList()
        val emb = embedImage(ready, pixels)
        val generic = dot(emb, ready.meta.generic, 0)
        return active.map { c ->
            val raw = dot(emb, c.text, 0) - generic
            mapOf("key" to c.key, "raw" to raw.toDouble(), "z" to ((raw - c.med) / c.mad).toDouble())
        }
    }

    fun scoreFile(context: Context, uri: String): List<Map<String, Any>> = score(stageFile(context, uri))

    fun release() {
        synchronized(loadLock) {
            val current = loaded
            loaded = null
            failure = null
            conditions = emptyList()
            synchronized(stageLock) { stages.clear() }
            synchronized(conditionLock) { textCache.clear() }
            try { current?.image?.close() } catch (error: Throwable) { Log.w(TAG, "release failed", error) }
        }
    }

    // ---------------------------------------------------------------- loading

    private fun ensureLoaded(context: Context): Loaded? {
        loaded?.let { return it }
        synchronized(loadLock) {
            loaded?.let { return it }
            if (failure != null) return null
            return try {
                load(context.applicationContext).also { loaded = it }
            } catch (error: Throwable) {
                // OutOfMemoryError and UnsatisfiedLinkError included: layer 2 is optional.
                failure = (error.message ?: error.javaClass.simpleName).take(200)
                Log.w(TAG, "layer 2 unavailable: $failure")
                null
            }
        }
    }

    private fun load(context: Context): Loaded {
        val present = context.assets.list(DIR)?.toSet() ?: emptySet()
        val absent = REQUIRED.filter { it !in present }
        if (absent.isNotEmpty()) throw FileNotFoundException("LAYER2_ASSETS_MISSING:${absent.joinToString(",")}")
        val meta = parseMeta(readAsset(context, "meta.json").toString(Charsets.UTF_8))
        val tokenizer = Layer2Tokenizer.parse(readAsset(context, "tokenizer.json").toString(Charsets.UTF_8))
        val bytes = readAsset(context, "population.f16")
        val rowBytes = meta.dim * 2
        require(bytes.isNotEmpty() && bytes.size % rowBytes == 0) { "LAYER2_POPULATION_INVALID" }
        val n = bytes.size / rowBytes
        val population = ShortArray(n * meta.dim)
        ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(population)
        val populationGeneric = FloatArray(n)
        val row = FloatArray(meta.dim)
        for (i in 0 until n) {
            halfRow(population, i, meta.dim, row)
            populationGeneric[i] = dot(row, meta.generic, 0)
        }
        val env = OrtEnvironment.getEnvironment()
        val image = openSession(context, env, "image.onnx", meta.version)
        Log.i(TAG, "loaded ${meta.version}: population=$n dim=${meta.dim}")
        return Loaded(env, image, tokenizer, meta, population, n, populationGeneric)
    }

    private fun parseMeta(json: String): Meta {
        val doc = JSONObject(json)
        // Assets exported for another preprocessing would score against the wrong population.
        require(doc.optString("preprocess") == PREPROCESS) { "LAYER2_META_PREPROCESS_MISMATCH" }
        val dim = doc.getInt("dim")
        require(dim in 1..4096) { "LAYER2_META_DIM_INVALID" }
        val genericArray = doc.getJSONArray("generic")
        require(genericArray.length() == dim) { "LAYER2_META_GENERIC_INVALID" }
        val generic = FloatArray(dim) { genericArray.getDouble(it).toFloat() }
        normalize(generic)
        val templatesArray = doc.optJSONArray("templates")
        val templates = if (templatesArray == null || templatesArray.length() == 0) listOf("{}")
        else (0 until templatesArray.length()).map { templatesArray.getString(it) }
        val tiersDoc = doc.getJSONObject("tiers")
        val tiers = HashMap<String, Double>()
        val keys = tiersDoc.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            tiers[key] = tiersDoc.getDouble(key)
        }
        return Meta(
            version = doc.getString("version"),
            dim = dim,
            templates = templates,
            generic = generic,
            madFloor = doc.optDouble("mad_floor", 0.004).toFloat(),
            madScale = doc.optDouble("mad_scale", 1.4826).toFloat(),
            tiers = tiers,
        )
    }

    private fun readAsset(context: Context, name: String): ByteArray =
        context.assets.open("$DIR/$name").use { it.readBytes() }

    private fun sessionOptions() = OrtSession.SessionOptions().apply {
        setIntraOpNumThreads(2)
        setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
    }

    /**
     * Uncompressed assets are memory-mapped straight out of the APK. A
     * compressed asset cannot be, so it is copied once into app storage under
     * the asset version and loaded from that path.
     */
    private fun openSession(context: Context, env: OrtEnvironment, name: String, version: String): OrtSession {
        val options = sessionOptions()
        try {
            val mapped = try {
                context.assets.openFd("$DIR/$name").use { afd ->
                    afd.createInputStream().use { input ->
                        input.channel.map(FileChannel.MapMode.READ_ONLY, afd.startOffset, afd.length)
                    }
                }
            } catch (_: FileNotFoundException) {
                null
            }
            if (mapped != null) return env.createSession(mapped, options)
            val safeVersion = version.replace(Regex("[^A-Za-z0-9._-]"), "_")
            val dir = File(context.filesDir, "$DIR/$safeVersion").apply { mkdirs() }
            val target = File(dir, name)
            if (!target.isFile || target.length() == 0L) {
                val partial = File(dir, "$name.part")
                context.assets.open("$DIR/$name").use { input -> partial.outputStream().use { input.copyTo(it, 1 shl 20) } }
                if (!partial.renameTo(target)) throw IllegalStateException("LAYER2_MODEL_COPY_FAILED")
                // Older asset versions are dead weight once a new one is in place.
                File(context.filesDir, DIR).listFiles()?.filter { it.isDirectory && it.name != safeVersion }?.forEach { it.deleteRecursively() }
            }
            return env.createSession(target.absolutePath, options)
        } finally {
            options.close()
        }
    }

    // ---------------------------------------------------------------- text

    private fun cacheKey(phrases: List<String>) = phrases.joinToString("\u0001")

    /** Loads the text tower only for the duration of the call: it is large and used only when conditions change. */
    private fun embedConditions(context: Context, ready: Loaded, missing: List<List<String>>) {
        val session = openSession(context, ready.env, "text.onnx", ready.meta.version)
        try {
            for (phrases in missing) {
                val texts = ArrayList<String>()
                for (phrase in phrases) for (template in ready.meta.templates) texts.add(template.replace("{}", phrase))
                val sum = FloatArray(ready.meta.dim)
                var start = 0
                while (start < texts.size) {
                    val batch = texts.subList(start, minOf(texts.size, start + TEXT_BATCH))
                    val embs = embedTexts(ready, session, batch)
                    for (row in embs.indices) {
                        val e = embs[row]
                        for (k in sum.indices) sum[k] += e[k]
                    }
                    start += TEXT_BATCH
                }
                for (k in sum.indices) sum[k] /= texts.size.toFloat()
                normalize(sum)
                textCache[cacheKey(phrases)] = sum
            }
        } finally {
            session.close()
        }
    }

    private fun embedTexts(ready: Loaded, session: OrtSession, texts: List<String>): Array<FloatArray> {
        val ctx = ready.tokenizer.contextLength
        val ids = LongArray(texts.size * ctx)
        texts.forEachIndexed { i, text -> ready.tokenizer.tokenize(text).copyInto(ids, i * ctx) }
        val input = if ("tokens" in session.inputNames) "tokens" else session.inputNames.first()
        OnnxTensor.createTensor(ready.env, LongBuffer.wrap(ids), longArrayOf(texts.size.toLong(), ctx.toLong())).use { tensor ->
            session.run(mapOf(input to tensor)).use { result ->
                val out = (result.get(0) as OnnxTensor).floatBuffer
                val dim = ready.meta.dim
                require(out.remaining() == texts.size * dim) { "LAYER2_TEXT_OUTPUT_SHAPE" }
                return Array(texts.size) { row ->
                    val e = FloatArray(dim)
                    out.get(e)
                    normalize(e)
                    e
                }
            }
        }
    }

    // ---------------------------------------------------------------- image

    private fun embedImage(ready: Loaded, pixels: FloatArray): FloatArray {
        val session = ready.image
        val input = if ("pixels" in session.inputNames) "pixels" else session.inputNames.first()
        OnnxTensor.createTensor(ready.env, FloatBuffer.wrap(pixels), longArrayOf(1, 3, SIZE.toLong(), SIZE.toLong())).use { tensor ->
            session.run(mapOf(input to tensor)).use { result ->
                val out = (result.get(0) as OnnxTensor).floatBuffer
                require(out.remaining() == ready.meta.dim) { "LAYER2_IMAGE_OUTPUT_SHAPE" }
                val emb = FloatArray(ready.meta.dim)
                out.get(emb)
                normalize(emb)
                return emb
            }
        }
    }

    /** Same path rules as the frame-difference meter: only the Host's own capture assets. */
    private fun decode(context: Context, uri: String): FloatArray {
        val parsed = Uri.parse(uri)
        require(parsed.scheme == "file" && parsed.authority.isNullOrEmpty()) { "FRAME_URI_MUST_BE_LOCAL" }
        val file = File(parsed.path ?: error("FRAME_PATH_REQUIRED")).canonicalFile
        val root = File(context.filesDir, "aios-media/assets").canonicalFile
        // X3 uses the existing owner-pinned transient capture directory.
        val x3Root = File(context.cacheDir, "aios-x3-look").canonicalFile
        require((file.parentFile == root || file.parentFile == x3Root) && file.extension.lowercase() in setOf("jpg", "jpeg", "png")) { "FRAME_PATH_NOT_AUTHORIZED" }
        require(file.isFile && file.length() in 1..20_000_000) { "FRAME_FILE_INVALID" }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        require(bounds.outWidth in 1..16384 && bounds.outHeight in 1..16384) { "FRAME_DIMENSIONS_INVALID" }
        // JPEG subsampling by powers of two only while both sides stay at or above 256;
        // then short side bilinear to 256 and a center crop, exactly as the research bench.
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= SIZE && bounds.outHeight / (sample * 2) >= SIZE) sample *= 2
        val bitmap = BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }) ?: error("FRAME_DECODE_FAILED")
        val argb = try {
            val w = bitmap.width; val h = bitmap.height
            require(w > 0 && h > 0) { "FRAME_DIMENSIONS_INVALID" }
            val source = IntArray(w * h)
            bitmap.getPixels(source, 0, w, 0, 0, w, h)
            Layer2Preprocess.shortSideCenterCrop(source, w, h, SIZE)
        } finally {
            bitmap.recycle()
        }
        val plane = SIZE * SIZE
        val out = FloatArray(3 * plane)
        for (i in 0 until plane) {
            val p = argb[i]
            out[i] = ((p shr 16) and 255) / 255f
            out[plane + i] = ((p shr 8) and 255) / 255f
            out[2 * plane + i] = (p and 255) / 255f
        }
        return out
    }

    // ---------------------------------------------------------------- population

    private fun populationStats(ready: Loaded, text: FloatArray): Pair<Float, Float> {
        val dim = ready.meta.dim
        val raws = FloatArray(ready.n)
        val row = FloatArray(dim)
        for (i in 0 until ready.n) {
            halfRow(ready.population, i, dim, row)
            raws[i] = dot(row, text, 0) - ready.populationGeneric[i]
        }
        val med = median(raws.copyOf())
        val deviations = FloatArray(raws.size) { abs(raws[it] - med) }
        val mad = maxOf(median(deviations) * ready.meta.madScale, ready.meta.madFloor)
        return med to mad
    }

    /** numpy.median: the mean of the two middle values for an even count. */
    private fun median(values: FloatArray): Float {
        values.sort()
        val n = values.size
        if (n == 0) return 0f
        return if (n % 2 == 1) values[n / 2] else ((values[n / 2 - 1].toDouble() + values[n / 2].toDouble()) / 2.0).toFloat()
    }

    // ---------------------------------------------------------------- math

    private fun dot(a: FloatArray, b: FloatArray, offset: Int): Float {
        var s = 0f
        for (k in a.indices) s += a[k] * b[offset + k]
        return s
    }

    private fun normalize(v: FloatArray) {
        var s = 0.0
        for (x in v) s += x.toDouble() * x
        val norm = sqrt(s).toFloat()
        if (norm > 0f) for (k in v.indices) v[k] /= norm
    }

    private fun halfRow(bits: ShortArray, row: Int, dim: Int, out: FloatArray) {
        val base = row * dim
        for (k in 0 until dim) out[k] = halfToFloat(bits[base + k].toInt() and 0xFFFF)
    }

    /** IEEE 754 half → float (android.util.Half needs API 26; minSdk is lower). */
    fun halfToFloat(h: Int): Float {
        val sign = (h shr 15) and 1
        val exp = (h shr 10) and 0x1F
        val mant = h and 0x3FF
        val bits = when {
            exp == 0 && mant == 0 -> sign shl 31
            exp == 0 -> {
                // Subnormal: normalise the mantissa.
                var m = mant
                var e = 0
                while ((m and 0x400) == 0) { m = m shl 1; e-- }
                m = m and 0x3FF
                (sign shl 31) or ((e + 1 + 127 - 15) shl 23) or (m shl 13)
            }
            exp == 0x1F -> (sign shl 31) or (0xFF shl 23) or (mant shl 13)
            else -> (sign shl 31) or ((exp - 15 + 127) shl 23) or (mant shl 13)
        }
        return java.lang.Float.intBitsToFloat(bits)
    }
}
