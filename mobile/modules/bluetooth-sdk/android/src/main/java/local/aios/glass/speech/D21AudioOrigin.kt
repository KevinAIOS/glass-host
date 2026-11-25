package local.aios.glass.speech

/** Immutable capture-lease identity, copied into a PCM chunk and retained by its utterance. */
data class D21AudioOrigin(val address: String, val generation: Long) {
    fun fields(): Map<String, Any> = mapOf("audioTargetAddress" to address, "audioGeneration" to generation)
    companion object {
        fun attach(fields: Map<String, Any>, origin: D21AudioOrigin?): Map<String, Any> = fields + (origin?.fields() ?: emptyMap())
    }
}
