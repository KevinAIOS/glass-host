package local.aios.glass.speech

/** Bounded diagnostic identities only; never changes input/output ownership or execution. */
internal class D21RuntimeTraceBindings(private val limit: Int = 128) {
    private var epoch = 0L
    @Synchronized fun clear() { epoch++; speech.clear(); inputs.clear(); frames.clear() }
    @Synchronized fun current(fields: Map<String, Any>): Boolean =
        fields["diagnosticTraceEpoch"]?.let { it == epoch } ?: true
    private val speech = LinkedHashMap<String, Map<String, Any>>()
    private val inputs = LinkedHashMap<String, Map<String, Any>>()
    private val frames = LinkedHashMap<Triple<String, String, String>, Map<String, Any>>()
    private fun valid(value: String) = value.length in 1..160 &&
        value.matches(Regex("[A-Za-z0-9_.:-]+")) && !value.contains(Regex("sk-|bearer|secret|api[_-]?key", RegexOption.IGNORE_CASE))
    private fun put(table: LinkedHashMap<String, Map<String, Any>>, key: String, fields: Map<String, Any>) {
        table.remove(key)
        table[key] = fields.toMap()
        while (table.size > limit) table.remove(table.keys.first())
    }
    @Synchronized fun setSpeech(token: String, outputId: String, runId: String, sessionId: String, isAck: Boolean): Boolean {
        if (!listOf(token, outputId, runId, sessionId).all(::valid)) return false
        put(speech, token, mapOf("output_id" to outputId, "run_id" to runId, "session_id" to sessionId, "isAck" to isAck, "diagnosticTraceEpoch" to epoch))
        return true
    }
    @Synchronized fun speechTrace(token: String): Map<String, Any> = speech[token]?.toMap() ?: emptyMap()
    @Synchronized fun bindInput(utteranceId: String, sessionId: String, runId: String): Boolean {
        if (!utteranceId.matches(Regex("voice_[0-9]+_[0-9]+")) || !listOf(sessionId, runId).all(::valid)) return false
        val fields = mapOf<String, Any>("session_id" to sessionId, "run_id" to runId)
        if (inputs[utteranceId]?.let { it != fields } == true) return false
        put(inputs, utteranceId, fields)
        return true
    }
    fun validFrameTrace(traceId: String): Boolean = valid(traceId)
    @Synchronized fun bindFrame(traceId: String, sessionId: String, runId: String): Boolean {
        if (!listOf(traceId, sessionId, runId).all(::valid)) return false
        val key = Triple(traceId, sessionId, runId)
        frames.remove(key)
        frames[key] = mapOf("session_id" to sessionId, "run_id" to runId)
        while (frames.size > limit) frames.remove(frames.keys.first())
        return true
    }
    @Synchronized fun frameTraces(traceId: String): List<Map<String, Any>> =
        frames.filterKeys { it.first == traceId }.values.map { it.toMap() }
    @Synchronized fun inputTrace(utteranceId: String): Map<String, Any> = inputs[utteranceId]?.toMap() ?: emptyMap()
}
