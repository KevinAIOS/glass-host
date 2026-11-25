package local.aios.glass.audio

import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.MediaPlayer
import android.media.AudioManager
import android.content.Context
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import org.json.JSONArray
import android.net.Uri
import com.mentra.bluetoothsdk.Bridge
import local.aios.glass.speech.D21VoiceDiagnostics
import kotlinx.coroutines.*

/** Bounds logging cost independently of playback duration; no new waits or polling. */
internal class SelectedPlaybackLogBudget {
    private var count = 0
    private var lastMs: Long? = null
    fun sample(nowMs: Long): Boolean {
        if (count >= 8 || lastMs?.let { nowMs - it < 500 } == true) return false
        count++
        lastMs = nowMs
        return true
    }
}

/** URL/local TTS playback with the same selected-device rule as live PCM output. */
object SelectedBluetoothPlayer {
    @Volatile private var active: Pair<String, CompletableDeferred<Unit>>? = null

    suspend fun awaitAiosStopped() = withContext(Dispatchers.Main.immediate) {
        withTimeout(2500) {
            while (active != null) delay(20)
        }
    }

    fun stop(id: String) { if (active?.first == id) active?.second?.cancel() }
    fun stopAll() { active?.second?.cancel() }

    suspend fun play(id: String, url: String, volume: Double,
        diagnosticTrace: Map<String, Any> = D21VoiceDiagnostics.speechTrace(id),
        diagnosticRequestAt: Long = android.os.SystemClock.elapsedRealtime()): Map<String, Any> = withContext(Dispatchers.Main.immediate) {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        require(volume.isFinite() && volume in 0.0..1.0)
        var selected: AudioDeviceInfo? = null
        var diagnosticPlayer: MediaPlayer? = null
        var diagnosticPrepared = false
        val logBudget = SelectedPlaybackLogBudget()
        // Bounded metadata-only logcat writes: no storage/network, no new delay, no route changes.
        // Android audio-service getters are synchronous; only stage logs and <=8 progress samples use them.
        fun audioDiagnostic(stage: String, errorType: String? = null) {
            runCatching {
                val manager = Bridge.getContext().getSystemService(Context.AUDIO_SERVICE) as AudioManager
                val stream = if (selected?.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
                    AudioManager.STREAM_VOICE_CALL else AudioManager.STREAM_MUSIC
                val row = JSONObject().put("schema", "aios.selected-playback/v1")
                    .put("playbackId", if (id.matches(Regex("[A-Za-z0-9_.:-]{1,160}"))) id else "invalid_id").put("stage", stage)
                    .put("monotonicMs", SystemClock.elapsedRealtime())
                    .put("clock", "android_elapsed_realtime_ms").put("pid", android.os.Process.myPid())
                    .put("mode", manager.mode).put("stream", stream)
                    .put("streamVolume", manager.getStreamVolume(stream))
                    .put("streamMuted", manager.isStreamMute(stream))
                    .put("requestedPlayerVolume", volume)
                    .put("acousticVerified", false)
                selected?.let { row.put("targetType", it.type).put("targetId", it.id) }
                runCatching { diagnosticPlayer?.routedDevice }.getOrNull()?.let {
                    row.put("routedType", it.type).put("routedId", it.id)
                }
                if (diagnosticPrepared) runCatching { diagnosticPlayer?.currentPosition }.getOrNull()?.let { row.put("positionMs", it) }
                // Available output endpoints are connectivity evidence, not audible-delivery evidence.
                row.put("availableOutputs", JSONArray(manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                    .take(16).map { JSONObject().put("type", it.type).put("id", it.id) }))
                errorType?.let { row.put("errorType", it.take(80)) }
                Log.i("AIOS_SELECTED_PLAYBACK", row.toString())
            }
        }
        val target = try {
            (SelectedBluetoothAudio.output() ?: error("BLUETOOTH_OUTPUT_NOT_SELECTED")).also {
                selected = it; audioDiagnostic("target_selected")
            }
        } catch (error: Throwable) {
            audioDiagnostic("failure_before_player", error.javaClass.simpleName)
            throw error
        }
        active?.second?.cancel()
        val ended = CompletableDeferred<Unit>()
        active = id to ended
        val player = MediaPlayer()
        diagnosticPlayer = player
        var outputLease: AutoCloseable? = null
        val diagnosticProgress = SelectedPlaybackProgress()
        fun observeDiagnosticProgress() {
            if (logBudget.sample(SystemClock.elapsedRealtime())) audioDiagnostic("progress")
            if (diagnosticTrace.isNotEmpty()) runCatching {
                diagnosticProgress.observe(player.currentPosition, android.os.SystemClock.elapsedRealtime())?.let { fields ->
                    D21VoiceDiagnostics.record("selected_audio_progress", diagnosticTrace + fields +
                        mapOf("speechRequestStartedMonotonicMs" to diagnosticRequestAt))
                }
            }
        }
        try {
            val prepared = CompletableDeferred<Unit>()
            player.setAudioAttributes(AudioAttributes.Builder().setUsage(
                if (target.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) AudioAttributes.USAGE_VOICE_COMMUNICATION
                else AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            player.setDataSource(Bridge.getContext(), Uri.parse(url))
            check(player.setPreferredDevice(target)) { "BLUETOOTH_OUTPUT_ROUTE_REJECTED" }
            player.setVolume(0f, 0f)
            player.setOnPreparedListener { diagnosticPrepared = true; audioDiagnostic("prepared"); prepared.complete(Unit) }
            player.setOnCompletionListener { audioDiagnostic("media_completion_callback"); observeDiagnosticProgress(); ended.complete(Unit) }
            player.setOnErrorListener { _, what, extra ->
                diagnosticPrepared = false
                audioDiagnostic("media_error", "MediaPlayer_$what/$extra")
                val error = IllegalStateException("BLUETOOTH_PLAYBACK_FAILED_$what/$extra")
                prepared.completeExceptionally(error); ended.completeExceptionally(error); true
            }
            audioDiagnostic("prepare_requested")
            player.prepareAsync()
            withTimeout(30_000) {
                while (!prepared.isCompleted) { ended.ensureActive(); delay(20) }
                prepared.await()
            }
            local.aios.glass.AiosRuntimeControl.requireRunning()
            ended.ensureActive()
            // Acquire only after preparation: a remote audio download must not
            // hold the microphone. Drain an old SCO attempt before MediaPlayer
            // starts and prevent its retry from muting the selected A2DP route.
            outputLease = SelectedBluetoothAudio.acquirePlaybackRoute(target)
            local.aios.glass.AiosRuntimeControl.requireRunning()
            ended.ensureActive()
            if (outputLease != null) {
                // A device switch while capture drains must not play on the old endpoint.
                val current = SelectedBluetoothAudio.output()
                check(current?.id == target.id && current?.type == target.type) { "BLUETOOTH_OUTPUT_TARGET_CHANGED" }
                audioDiagnostic("media_route_lease_acquired")
            }
            player.start()
            audioDiagnostic("started_muted")
            withTimeout(3000) {
                while (!SelectedBluetoothAudio.acceptsOutput(player.routedDevice, target)) {
                    local.aios.glass.AiosRuntimeControl.requireRunning()
            ended.ensureActive(); delay(20)
                }
            }
            audioDiagnostic("route_accepted")
            // Rewind the muted startup so short prompts retain their first syllable.
            val sought = CompletableDeferred<Unit>()
            player.setOnSeekCompleteListener { audioDiagnostic("seek_completed"); sought.complete(Unit) }
            audioDiagnostic("seek_requested")
            player.seekTo(0)
            withTimeout(3000) { sought.await() }
            local.aios.glass.AiosRuntimeControl.requireRunning()
            ended.ensureActive()
            check(SelectedBluetoothAudio.acceptsOutput(player.routedDevice, target)) { "BLUETOOTH_OUTPUT_ROUTE_LOST" }
            SelectedBluetoothAudio.recordOutput(target)
            player.setVolume(volume.toFloat(), volume.toFloat())
            audioDiagnostic("unmuted")
            if (diagnosticTrace.isNotEmpty()) runCatching { diagnosticProgress.unmuted(player.currentPosition) }
            while (!ended.isCompleted) {
                observeDiagnosticProgress()
                check(SelectedBluetoothAudio.acceptsOutput(player.routedDevice, target)) { "BLUETOOTH_OUTPUT_ROUTE_LOST" }
                delay(20)
            }
            ended.await()
            audioDiagnostic("completed")
            mapOf("durationMs" to player.duration)
        } catch (error: Throwable) {
            audioDiagnostic(if (error is CancellationException) "cancelled" else "failure", error.javaClass.simpleName)
            throw error
        } finally {
            runCatching { player.setVolume(0f, 0f) }; runCatching { player.stop() }; runCatching { player.release() }
            diagnosticPrepared = false
            diagnosticPlayer = null
            audioDiagnostic("released")
            if (active?.first == id) active = null
            // Stop/release the media player before capture may reacquire focus.
            outputLease?.close()
            if (outputLease != null) audioDiagnostic("media_route_lease_released")
        }
    }
}
