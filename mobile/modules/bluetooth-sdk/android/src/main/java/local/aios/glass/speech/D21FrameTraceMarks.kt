package local.aios.glass.speech

/** Frame arrival observations stay in memory, independently of the audio evidence ring. */
internal class D21FrameTraceMarks(private val limit: Int = 128) {
    data class Mark(val traceId: String, val monotonicMs: Long, val pid: Int)
    private val marks = LinkedHashMap<String, Mark>()
    @Synchronized fun mark(traceId: String, monotonicMs: Long, pid: Int) {
        if (marks.containsKey(traceId)) return
        marks[traceId] = Mark(traceId, monotonicMs, pid)
        while (marks.size > limit) marks.remove(marks.keys.first())
    }
    @Synchronized fun snapshot(): List<Mark> = marks.values.toList()
    @Synchronized fun clear() { marks.clear() }
}
