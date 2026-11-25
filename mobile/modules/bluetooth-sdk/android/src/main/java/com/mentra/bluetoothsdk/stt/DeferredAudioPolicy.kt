package com.mentra.bluetoothsdk.stt

/** An optional audio resource created once on demand, never by reset/teardown. */
internal class DeferredAudioPolicy<T : Any>(
    private val create: () -> T?,
    private val release: (T) -> Unit,
) {
    private var attempted = false
    private var closed = false
    private var value: T? = null

    @Synchronized fun use(action: (T) -> Unit) {
        if (closed) return
        if (!attempted) {
            attempted = true
            value = create()
        }
        value?.let(action)
    }

    @Synchronized fun ifInitialized(action: (T) -> Unit) {
        if (!closed) value?.let(action)
    }

    @Synchronized fun close() {
        if (closed) return
        closed = true
        val old = value
        value = null
        old?.let(release)
    }
}
