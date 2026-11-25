package local.aios.glass.meta

import android.content.Context
import android.util.AtomicFile
import java.io.File
import org.json.JSONObject

/** Shared by the Expo bridge and native storage fault tests. */
class AtomicMediaIndex(context: Context) {
    private val file = File(context.filesDir, "aios-media/index.json")

    fun read(): String? {
        if (!file.exists() && !File(file.path + ".bak").exists()) return null
        return AtomicFile(file).openRead().use { it.bufferedReader().readText() }
    }

    fun write(json: String) {
        require(json.length <= 16 * 1024 * 1024) { "MEDIA_INDEX_TOO_LARGE" }
        JSONObject(json)
        check(file.parentFile!!.isDirectory || file.parentFile!!.mkdirs())
        val atomic = AtomicFile(file)
        val out = atomic.startWrite()
        try {
            out.write(json.toByteArray(Charsets.UTF_8))
            atomic.finishWrite(out)
        } catch (error: Throwable) {
            atomic.failWrite(out)
            throw error
        }
    }
}
