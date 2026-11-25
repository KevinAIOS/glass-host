package local.aios.glass.speech

/** One utterance, one decision. Clock is Android's monotonic elapsed time, not audio time. */
internal class D21AsrChoice {
    data class Decision(val text: String, val source: String, val waitMs: Long)
    private var local: String? = null
    private var readyAt: Long? = null
    private var cloud: String? = null
    private var failed = false
    private var settled = false

    @Synchronized fun localReady(text: String, now: Long): Decision? {
        if (settled || readyAt != null) return null
        local = text
        readyAt = now
        return decide(now)
    }

    @Synchronized fun cloudFinal(text: String, now: Long): Decision? {
        if (settled) return null
        // Only the transport's authoritative task final reaches this method, never a partial.
        if (text.isBlank()) failed = true else cloud = text
        return decide(now)
    }

    @Synchronized fun unavailable(now: Long): Decision? {
        if (settled) return null
        failed = true
        return decide(now)
    }

    @Synchronized fun timeout(now: Long): Decision? = decide(now)
    @Synchronized fun cancel() { settled = true }

    private fun decide(now: Long): Decision? {
        if (settled) return null
        val start = readyAt ?: return null
        val elapsed = (now-start).coerceAtLeast(0)
        // At the deadline, local wins even if a delayed cloud callback runs before the timer.
        val useCloud = !failed && elapsed < WAIT_MS && cloud != null
        if (!useCloud && !failed && elapsed < WAIT_MS) return null
        settled = true
        return Decision(if (useCloud) cloud!! else local!!, if (useCloud) "cloud" else "local", elapsed)
    }

    companion object { const val WAIT_MS = 200L }
}
