package local.aios.glass.meta

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.combine

internal open class CameraFrameUnavailable(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)

/**
 * How long a frame request waits before it gives up on a session. With the glasses' HFP microphone up, Meta's
 * stream reaches STREAMING but its first frame can take ~8.5 s and later frames come sparsely (10-08 18:42).
 * Restarting such a session also restarts the glasses' SCO microphone route, so a STREAMING session is only
 * never restarted just because a frame request expires. Only explicit DAT terminal evidence
 * authorizes recovery; these limits bound the caller's wait, not the camera's lifetime.
 */
internal data class FrameWaitTiming(
  /** No STREAMING state yet: give up on the session this long after the request started. */
  val beforeStreamingMs: Long = 15_000,
  /** STREAMING but no frame yet: wait this long after STREAMING for the first one. */
  val firstFrameMs: Long = 20_000,
  /** Frames came before: the session counts as stalled only after this long with no frame at all. */
  val stallMs: Long = 15_000,
  /** A frame no older than this is good enough when no newer one comes within [newFrameWaitMs]. */
  val reuseMaxAgeMs: Long = 5_000,
  /** How long to wait for a newer frame before settling for a recent one already delivered or older than fresh. */
  val newFrameWaitMs: Long = 2_000,
)

/** Frames are immutable owned copies; age is measured from receipt, not after decoding. */
internal class FreshVideoFrame<T>(
  private val nowMs: () -> Long,
  private val maxAgeMs: Long = 1_000,
  private val timing: FrameWaitTiming = FrameWaitTiming(),
) {
  data class Frame<T>(val value: T, val receivedAtMs: Long, val sequence: Long)
  private val latest = MutableStateFlow<Frame<T>?>(null)
  private val failure = MutableStateFlow<CameraFrameUnavailable?>(null)
  private val streamingSince = MutableStateFlow<Long?>(null)
  /** Bumped on every change, so a waiter never misses one between deciding and suspending. */
  private val version = MutableStateFlow(0L)
  private var sequence = 0L
  private var delivered = 0L
  fun offer(value: T, receivedAtMs: Long) {
    if (failure.value != null) return
    latest.value = Frame(value, receivedAtMs, ++sequence)
    version.value++
  }
  fun fail(error: CameraFrameUnavailable) {
    // A collector ending after DAT stops must not erase the SDK proof needed by shared waiters.
    if (failure.value is ConfirmedCameraFailure && error !is ConfirmedCameraFailure) return
    failure.value = error; version.value++
  }
  /** The current session reported STREAMING (first time since the last [clear]) at [atMs]. */
  fun streaming(atMs: Long) {
    if (failure.value != null || streamingSince.value != null) return
    streamingSince.value = atMs
    version.value++
  }
  fun clear() { latest.value = null; failure.value = null; streamingSince.value = null; version.value++ }
  /** The stream reported itself broken (ended, closed, receiver failed) since the last [clear]. */
  fun failed(): Boolean = failure.value != null
  fun confirmedFailure(): ConfirmedCameraFailure? = failure.value as? ConfirmedCameraFailure
  /** A validated raw frame from the same running stream invalidates queued terminal evidence. */
  fun resumed() {
    if (failure.value is ConfirmedCameraFailure) { failure.value = null; version.value++ }
  }

  /**
   * A frame for one capture: a fresh new one when it comes, else a recent one (≤ [FrameWaitTiming.reuseMaxAgeMs]).
   * Only a confirmed SDK terminal failure permits one recovery via [restart]. Silence is not proof.
   */
  suspend fun awaitWithOneRestart(currentSnapshot: Boolean = false, restart: suspend (reason: String) -> Unit): Frame<T> {
    try {
      return awaitUsable(currentSnapshot)
    } catch (error: ConfirmedCameraFailure) {
      currentCoroutineContext().ensureActive()
      restart(error.message ?: "CAMERA_NO_FRAME")
    }
    try {
      return awaitUsable(currentSnapshot)
    } catch (stalled: SessionStalled) {
      currentCoroutineContext().ensureActive()
      throw CameraFrameUnavailable("CAMERA_NO_FRAME_AFTER_RESTART", stalled)
    }
  }

  /** The caller's wait expired. This says nothing about whether the SDK session is broken. */
  private class SessionStalled(reason: String) : CameraFrameUnavailable(reason)

  private suspend fun awaitUsable(currentSnapshot: Boolean): Frame<T> {
    val started = nowMs()
    while (true) {
      val seen = version.value
      when (val next = decide(started, nowMs(), currentSnapshot)) {
        is Decision.Deliver -> return next.frame.also { delivered = it.sequence }
        is Decision.Wait -> withTimeoutOrNull(next.ms.coerceAtLeast(MIN_WAIT_MS)) { version.first { it != seen } }
      }
    }
  }

  private sealed interface Decision<out T> {
    data class Deliver<T>(val frame: Frame<T>) : Decision<T>
    data class Wait(val ms: Long) : Decision<Nothing>
  }

  private fun decide(startedAt: Long, now: Long, currentSnapshot: Boolean): Decision<T> {
    failure.value?.let { throw it }
    val frame = latest.value
    if (frame != null && (currentSnapshot || frame.sequence > delivered) && now - frame.receivedAtMs in 0..maxAgeMs) return Decision.Deliver(frame)
    val reuseFrom = startedAt + timing.newFrameWaitMs
    if (!currentSnapshot && frame != null && now - frame.receivedAtMs in 0..timing.reuseMaxAgeMs && now >= reuseFrom) return Decision.Deliver(frame)
    val streamingAt = streamingSince.value
    val stallAt = when {
      frame != null -> maxOf(frame.receivedAtMs + timing.stallMs, reuseFrom)
      streamingAt != null -> streamingAt + timing.firstFrameMs
      else -> startedAt + timing.beforeStreamingMs
    }
    if (now >= stallAt) {
      throw SessionStalled(when {
        frame != null -> "CAMERA_STREAM_SILENT"
        streamingAt != null -> "CAMERA_NO_FIRST_FRAME"
        else -> "CAMERA_NOT_STREAMING"
      })
    }
    var wakeAt = stallAt
    if (frame != null && now < reuseFrom && reuseFrom - frame.receivedAtMs <= timing.reuseMaxAgeMs) wakeAt = minOf(wakeAt, reuseFrom)
    return Decision.Wait(wakeAt - now)
  }

  suspend fun awaitFresh(reuseDelivered: Boolean = false): Frame<T> = combine(latest, failure) { frame, error ->
    if (error != null) throw error
    frame
  }.first { frame ->
    frame != null && (reuseDelivered || frame.sequence > delivered) && nowMs() - frame.receivedAtMs in 0..maxAgeMs
  }!!

  private companion object { const val MIN_WAIT_MS = 50L }
}
