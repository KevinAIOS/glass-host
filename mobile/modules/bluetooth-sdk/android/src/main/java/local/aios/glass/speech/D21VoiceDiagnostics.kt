package local.aios.glass.speech

import android.content.Context
import android.os.SystemClock
import com.mentra.bluetoothsdk.Bridge
import local.aios.glass.audio.SelectedBluetoothAudio
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque

/** Bounded timing evidence only. Never receives PCM, transcripts or synthesis text. */
object D21VoiceDiagnostics {
    private val clockId = "android_" + java.util.UUID.randomUUID().toString()
    private var sequence = 0L
    private val messageBindings = LinkedHashMap<String, Map<String, Any>>()
    private val events = ArrayDeque<JSONObject>()
    private var restored = false
    @Synchronized private fun restore() {
        if (restored) return
        restored = true
        runCatching {
            val raw = Bridge.getContext().getSharedPreferences("aios_d21_voice_timing", Context.MODE_PRIVATE).getString("events", null) ?: return@runCatching
            val saved = JSONArray(raw)
            for (index in maxOf(0, saved.length() - 128) until saved.length()) {
                val row = saved.optJSONObject(index) ?: continue
                // Keep the original startup clock. Never relabel restored rows with this process's clock.
                if (row.optString("eventId").isNotEmpty() && row.optString("clockId").isNotEmpty()) events.addLast(row)
            }
        }
    }
    private val traceBindings = D21RuntimeTraceBindings()
    private val frameMarks = D21FrameTraceMarks()
    private val frameStageMarks = LinkedHashMap<String, LinkedHashMap<String, Long>>()
    private val frameStageBindings = LinkedHashSet<String>()
    private val frameStages = setOf("guardian_clip_started", "guardian_clip_completed", "guardian_frame_submitted", "guardian_confirmation_received")
    // Preparation can finish before a confirmed output exists. Keep only timing
    // marks until that exact output binds the private token; never guess by time.
    private val speechStageMarks = LinkedHashMap<String, LinkedHashMap<String, Long>>()
    private val speechStages = setOf("guardian_output_received", "speech_preparation_started", "speech_preparation_completed",
        "prepared_commit_wait_started", "prepared_commit_wait_completed")

    @Synchronized fun setSpeechTrace(token: String, outputId: String, runId: String, sessionId: String, isAck: Boolean): Boolean {
        if (!traceBindings.setSpeech(token, outputId, runId, sessionId, isAck)) return false
        speechStageMarks.remove(token)?.forEach { (stage, at) ->
            record(stage, traceBindings.speechTrace(token) + mapOf("monotonicMs" to at))
        }
        return true
    }
    @Synchronized fun markSpeechStage(token: String, stage: String): Boolean {
        if (!traceBindings.validFrameTrace(token) || stage !in speechStages) return false
        val at = SystemClock.elapsedRealtime()
        val trace = traceBindings.speechTrace(token)
        if (trace.isNotEmpty()) record(stage, trace + mapOf("monotonicMs" to at))
        else {
            speechStageMarks.getOrPut(token) { linkedMapOf() }.putIfAbsent(stage, at)
            while (speechStageMarks.size > 128) speechStageMarks.remove(speechStageMarks.keys.first())
        }
        return true
    }
    @Synchronized fun bindInputMessage(utteranceId: String, sessionId: String, messageId: String): Boolean {
        restore()
        val safe = Regex("[A-Za-z0-9_.:-]{1,160}")
        if (!utteranceId.matches(Regex("voice_[0-9]+_[0-9]+")) || !sessionId.matches(safe) || !messageId.matches(safe)) return false
        val fields = mapOf<String, Any>("session_id" to sessionId, "client_message_id" to messageId)
        if (messageBindings[utteranceId]?.let { it != fields } == true) return false
        messageBindings[utteranceId] = fields
        record("input_message_bound", fields + mapOf("utteranceId" to utteranceId))
        while (messageBindings.size > 128) messageBindings.remove(messageBindings.keys.first())
        // Persist the association into the actual captured input rows, not only a read-time clone.
        events.forEach { row -> if (row.optString("clockId") == clockId && row.optString("utteranceId") == utteranceId) fields.forEach { (k, v) -> row.put(k, v) } }
        runCatching { Bridge.getContext().getSharedPreferences("aios_d21_voice_timing", Context.MODE_PRIVATE).edit()
            .putString("events", JSONArray(events.toList()).toString()).apply() }
        return true
    }
    fun speechTrace(token: String): Map<String, Any> = traceBindings.speechTrace(token)
    fun bindInputTrace(utteranceId: String, sessionId: String, runId: String): Boolean =
        traceBindings.bindInput(utteranceId, sessionId, runId)

    @Synchronized fun markFrameTrace(traceId: String): Boolean {
        if (!traceBindings.validFrameTrace(traceId)) return false
        frameMarks.mark(traceId, SystemClock.elapsedRealtime(), android.os.Process.myPid())
        return true
    }
    @Synchronized fun markFrameStage(traceId: String, stage: String): Boolean {
        if (!traceBindings.validFrameTrace(traceId) || stage !in frameStages || frameMarks.snapshot().none { it.traceId == traceId }) return false
        frameStageMarks.getOrPut(traceId) { linkedMapOf() }.putIfAbsent(stage, SystemClock.elapsedRealtime())
        while (frameStageMarks.size > 128) frameStageMarks.remove(frameStageMarks.keys.first())
        publishFrameStages(traceId)
        return true
    }
    private fun publishFrameStages(traceId: String) {
        for (binding in traceBindings.frameTraces(traceId)) {
            frameStageMarks[traceId]?.forEach { (stage, at) ->
                val key = "$traceId:${binding["session_id"]}:${binding["run_id"]}:$stage"
                if (frameStageBindings.add(key)) record(stage, binding + mapOf("trace_id" to traceId, "monotonicMs" to at))
            }
        }
        while (frameStageBindings.size > 512) frameStageBindings.remove(frameStageBindings.first())
    }
    @Synchronized fun bindFrameTrace(traceId: String, sessionId: String, runId: String): Boolean {
        if (!traceBindings.bindFrame(traceId, sessionId, runId)) return false
        // Preserve the original frame mark with its exact accepted run, including across process death.
        frameMarks.snapshot().firstOrNull { it.traceId == traceId }?.let { mark ->
            record("target_frame_timing", mapOf("eventId" to "${clockId}:frame:${traceId}",
                "trace_id" to traceId, "session_id" to sessionId, "run_id" to runId,
                "monotonicMs" to mark.monotonicMs,
                "frameCallbackMonotonicMs" to mark.monotonicMs,
                "frameTimestampBasis" to "native_mark_on_js_callback_not_sensor_capture"))
        }
        publishFrameStages(traceId)
        return true
    }

    @Synchronized fun clearTraceAssociations(): Boolean {
        restored = true
        traceBindings.clear()
        messageBindings.clear()
        events.clear()
        frameMarks.clear()
        frameStageMarks.clear()
        frameStageBindings.clear()
        speechStageMarks.clear()
        runCatching {
            Bridge.getContext().getSharedPreferences("aios_d21_voice_timing", Context.MODE_PRIVATE).edit()
                .remove("latest").remove("events").apply()
        }
        return true
    }

    /** Read-only merge: audio ring 128 + frame marks 128 + at most 128 binding clones. */
    @Synchronized fun snapshot(): String {
        restore()
        val audioRows = events.map { event ->
            val copy = JSONObject(event.toString())
            if (copy.optString("clockId") == clockId) {
                // elapsedRealtime never resets within this process. Capture epoch is preserved
                // in generation; clockGeneration denotes the shared same-pid diagnostic clock.
                copy.put("clockGeneration", 0)
                messageBindings[copy.optString("utteranceId", "")]?.forEach { (key, value) -> copy.put(key, value) }
                traceBindings.inputTrace(copy.optString("utteranceId", "")).forEach { (key, value) -> copy.put(key, value) }
            }
            copy
        }
        val frameRows = frameMarks.snapshot().flatMap { mark ->
            val fields = mapOf<String, Any>("event" to "target_frame_timing", "trace_id" to mark.traceId,
                "clock" to "android_elapsed_realtime_ms", "clockId" to clockId,
                "eventId" to "${clockId}:frame:${mark.traceId}", "clockGeneration" to 0, "pid" to mark.pid,
                "monotonicMs" to mark.monotonicMs, "frameCallbackMonotonicMs" to mark.monotonicMs,
                "frameTimestampBasis" to "native_mark_on_js_callback_not_sensor_capture")
            val bindings = if (mark.pid == android.os.Process.myPid()) traceBindings.frameTraces(mark.traceId) else emptyList()
            if (bindings.isEmpty()) listOf(JSONObject(fields)) else bindings.map { JSONObject(fields + it) }
        }
        // The independent tables already enforce this bound; keep the serialization hard-capped.
        return JSONArray((audioRows + frameRows).take(384)).toString()
    }

    @Synchronized fun record(event: String, fields: Map<String, Any> = emptyMap()) {
        restore()
        if (!traceBindings.current(fields)) return
        runCatching {
            val proof = JSONObject(mapOf("event" to event, "clock" to "android_elapsed_realtime_ms",
                "monotonicMs" to SystemClock.elapsedRealtime(), "wallTimeMs" to System.currentTimeMillis(),
                "pid" to android.os.Process.myPid(), "clockId" to clockId, "eventId" to "${clockId}:${++sequence}", "route" to SelectedBluetoothAudio.snapshot(),
                "fullDuplexVerified" to false) + fields + (messageBindings[fields["utteranceId"] as? String ?: ""] ?: emptyMap()))
            events.addLast(proof)
            while (events.size > 128) events.removeFirst()
            Bridge.getContext().getSharedPreferences("aios_d21_voice_timing", Context.MODE_PRIVATE).edit()
                .putString("latest", proof.toString()).putString("events", JSONArray(events.toList()).toString()).apply()
            android.util.Log.i("AIOS_D21_TIMING", proof.toString())
        }
    }
}
