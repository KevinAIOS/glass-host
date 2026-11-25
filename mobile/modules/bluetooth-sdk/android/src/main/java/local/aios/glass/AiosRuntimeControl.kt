package local.aios.glass

import android.content.Context
import android.os.SystemClock
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.utils.audio.PcmStreamManager
import local.aios.glass.audio.SelectedBluetoothAudio
import local.aios.glass.audio.SelectedBluetoothPlayer
import local.aios.glass.speech.D21VoiceCapture
import local.aios.glass.speech.D21VoicePlayback
import java.util.concurrent.CopyOnWriteArraySet

/** Local-device stop latch. No credentials, cloud configuration or pairing are changed. */
object AiosRuntimeControl {
    const val RESUME_ACTION = "local.aios.glass.action.RESUME_AIOS"
    private var resumeToken = ""
    fun resumeIntent(intent: android.content.Intent): android.content.Intent =
        intent.setAction(RESUME_ACTION).putExtra("aios_resume_token", resumeToken)
    fun acceptsResumeIntent(intent: android.content.Intent): Boolean =
        intent.action == RESUME_ACTION && resumeToken.isNotEmpty() &&
            intent.getStringExtra("aios_resume_token") == resumeToken
    @Volatile private var initialized = false
    @Volatile private var paused = false
    @Volatile private var hasPaused = false
    @Volatile private var pauseEpoch = 0L
    @Volatile var generation = 0L
        private set
    @Volatile var phase = "running"
        private set
    private var context: Context? = null
    @Volatile private var nativeStopFailed = false
    val listeners = CopyOnWriteArraySet<(Map<String, Any>) -> Unit>()

    @Synchronized fun initialize(value: Context) {
        if (initialized) return
        context = value.applicationContext
        if (value.packageName == "local.aios.glass") {
            val prefs = value.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE)
            pauseEpoch = prefs.getLong("pause_epoch", 0L)
            resumeToken = prefs.getString("resume_token", null) ?: java.util.UUID.randomUUID().toString().also {
                check(prefs.edit().putString("resume_token", it).commit()) { "AIOS_PAUSE_PERSIST_FAILED" }
            }
        }
        paused = value.packageName == "local.aios.glass" &&
            value.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE).getBoolean("paused", false)
        hasPaused = value.packageName == "local.aios.glass" && (paused ||
            value.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE).getBoolean("has_paused", false))
        phase = if (paused) "pausing" else "running"
        initialized = true
    }
    fun isPaused(): Boolean {
        if (!initialized) runCatching { initialize(Bridge.getContext()) }
        return paused
    }
    fun requireRunning() { check(!isPaused()) { "AIOS_PAUSED" } }
    fun snapshot(): Map<String, Any> = mapOf("paused" to isPaused(), "generation" to generation,
        "phase" to phase, "hasPaused" to hasPaused, "pauseEpoch" to pauseEpoch, "nativeStopFailed" to nativeStopFailed, "monotonicMs" to SystemClock.elapsedRealtime())
    private fun notifyState() { val state = snapshot(); listeners.forEach { runCatching { it(state) } } }

    @Synchronized fun setPaused(value: Boolean): Boolean {
        check(context?.packageName == "local.aios.glass") { "AIOS_HOST_REQUIRED" }
        if (!value && !paused) return false
        if (value && paused && phase != "pause_failed") return true
        if (!value) {
            check(phase == "paused" && !nativeStopFailed) { "AIOS_PAUSE_NOT_COMPLETE" }
            check(context!!.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE)
                .edit().putBoolean("paused", false).commit()) { "AIOS_PAUSE_PERSIST_FAILED" }
        }
        // Set the in-memory gate first; a disk failure must never reopen admission.
        paused = value
        if (value) { hasPaused = true; pauseEpoch++ }
        generation++
        phase = if (value) "pausing" else "running"
        nativeStopFailed = false
        // Persist the stop boundary before teardown: process death during teardown must
        // not revive old tasks. The epoch and pause intent are one atomic preferences edit.
        val saved = !value || context!!.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE)
            .edit().putBoolean("paused", true).putBoolean("has_paused", hasPaused)
            .putLong("pause_epoch", pauseEpoch).commit()
        if (value) {
            // Independent teardown: one failing subsystem cannot skip the others or the JS stop event.
            fun stop(block: () -> Unit) { if (runCatching(block).isFailure) nativeStopFailed = true }
            stop { D21VoiceCapture.pause(true) }
            stop { SelectedBluetoothAudio.setRequired(false) }
            stop { D21VoicePlayback.cancel() }
            stop { D21VoicePlayback.stopSample() }
            stop { SelectedBluetoothPlayer.stopAll() }
            stop { PcmStreamManager.abortAll() }
            stop { DeviceManager.getInstance().updateMicState() }
        }
        nativeStopFailed = nativeStopFailed || !saved
        if (nativeStopFailed) phase = "pause_failed"
        context!!.sendBroadcast(android.content.Intent("local.aios.glass.action.PAUSE_STATE_CHANGED")
            .setPackage(context!!.packageName).putExtra("paused", paused).putExtra("generation", generation))
        notifyState()
        check(saved) { "AIOS_PAUSE_PERSIST_FAILED" }
        return paused
    }
    @Synchronized fun completePause(expectedGeneration: Long, error: String?) {
        if (!paused || generation != expectedGeneration) return
        phase = if (error.isNullOrBlank() && !nativeStopFailed) "paused" else "pause_failed"
        notifyState()
    }
}
