package local.aios.glass.speech

import android.content.Context
import java.io.File
import java.security.MessageDigest
import org.json.JSONObject
import com.mentra.bluetoothsdk.stt.STTTools
import com.mentra.core.tts.TTSTools

/** Install only immutable, hash-pinned APK assets. No account, network or archive extraction. */
object BundledSpeech {
    private fun digest(file: File): String {
        val hash = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(65536)
            while (true) { val n = input.read(buffer); if (n < 0) break; hash.update(buffer, 0, n) }
        }
        return hash.digest().joinToString("") { "%02x".format(it) }
    }
    @Synchronized fun install(context: Context, includeTts: Boolean = true): Map<String, String> {
        val manifest = JSONObject(context.assets.open("aios-speech/manifest.json").bufferedReader().use { it.readText() })
        val entries = manifest.getJSONArray("files")
        for (i in 0 until entries.length()) {
            val entry = entries.getJSONObject(i)
            val relative = entry.getString("path")
            require(Regex("(?:stt_models|tts_models)/zh/[A-Za-z0-9._/-]+").matches(relative))
            require(relative.split('/').none { it == ".." || it.isEmpty() })
            if (!includeTts && relative.startsWith("tts_models/")) continue
            val target = File(context.filesDir, relative)
            val expected = entry.getString("sha256")
            if (target.isFile && digest(target) == expected) continue
            target.parentFile!!.mkdirs()
            val temp = File(target.parentFile, target.name + ".pending")
            try {
                context.assets.open("aios-speech/$relative").use { src -> temp.outputStream().use { src.copyTo(it) } }
                check(digest(temp) == expected) { "SPEECH_ASSET_DIGEST_MISMATCH" }
                check(temp.renameTo(target)) { "SPEECH_ASSET_INSTALL_FAILED" }
            } finally { temp.delete() }
        }
        val stt = File(context.filesDir, "stt_models/zh").absolutePath
        val tts = File(context.filesDir, "tts_models/zh").absolutePath
        check(STTTools.validateSTTModel(stt) && (!includeTts || TTSTools.validateTTSModel(tts))) { "SPEECH_MODELS_INVALID" }
        STTTools.setSttModelDetails(context, stt, "zh-CN")
        if (includeTts) TTSTools.setTtsModelDetails(context, tts, "zh-CN")
        return mapOf("stt" to stt, "language" to "zh-CN") + if (includeTts) mapOf("tts" to tts) else emptyMap()
    }
}
