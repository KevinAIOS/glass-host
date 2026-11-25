package local.aios.glass.meta

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Status checks have a bounded caller wait, even when DAT blocks before suspending.
 * At most one detached IO probe can exist; it retains the session lock until DAT
 * really returns. Timed-out/cancelled probes can never cache a late permission.
 */
internal class PermissionState(
  private val query: suspend () -> Boolean,
  private val nowMs: () -> Long,
  private val ttlMs: Long = 5_000,
  private val budgetMs: Long = 2_500,
  probeDispatcher: CoroutineDispatcher = Dispatchers.IO,
  private val diagnostic: (String, Long) -> Unit = { _, _ -> },
) {
  private val session = Mutex()
  private val stateLock = Any()
  private val probeScope = CoroutineScope(SupervisorJob() + probeDispatcher)
  private class Probe(val result: Deferred<Boolean>, var valid: Boolean = true)
  private var probe: Probe? = null
  private var checkedAt: Long? = null
  @Volatile var granted: Boolean = false
    private set

  private fun cached(): Boolean? = synchronized(stateLock) {
    if (checkedAt?.let { nowMs() - it in 0 until ttlMs } == true) granted else null
  }
  private fun invalidate(expected: Probe? = null) = synchronized(stateLock) {
    expected?.valid = false
    granted = false
    checkedAt = null
  }
  private fun acquireProbe(): Probe = synchronized(stateLock) {
    probe?.let { if (!it.result.isCompleted || it.valid) return@synchronized it }
    Probe(probeScope.async { session.withLock { query() } }).also { probe = it }
  }
  suspend fun check(): Boolean {
    currentCoroutineContext().ensureActive()
    cached()?.let { return it }
    val started = nowMs()
    var selected: Probe? = null
    var outcome = "failed"
    try {
      val checked = withTimeoutOrNull(budgetMs) {
        while (true) {
          cached()?.let { outcome = "cached"; return@withTimeoutOrNull it }
          invalidate()
          val current = acquireProbe()
          selected = current
          val result = current.result.await()
          currentCoroutineContext().ensureActive()
          val accepted = synchronized(stateLock) {
            if (!current.valid) false else {
              granted = result; checkedAt = nowMs()
              if (probe === current) probe = null
              true
            }
          }
          if (accepted) { outcome = "completed"; return@withTimeoutOrNull result }
          // A prior waiter abandoned this still-running probe. It has now
          // retired, so a fresh query may use the remaining caller budget.
        }
        @Suppress("UNREACHABLE_CODE") false
      }
      if (checked == null) {
        invalidate(selected)
        outcome = "timeout"
        return false
      }
      return checked
    } catch (error: CancellationException) {
      invalidate(selected)
      outcome = "cancelled"
      throw error
    } catch (error: Throwable) {
      invalidate(selected)
      throw error
    } finally { diagnostic(outcome, nowMs() - started) }
  }

  suspend fun request(prompt: suspend () -> Boolean): Boolean {
    if (check()) return true
    val started = nowMs()
    val owner = Any()
    try {
      if (withTimeoutOrNull(budgetMs) { session.lock(owner); true } != true) {
        if (session.holdsLock(owner)) session.unlock(owner)
        invalidate()
        diagnostic("prompt_lock_timeout", nowMs() - started)
        return false
      }
    }
    catch (error: Throwable) {
      if (session.holdsLock(owner)) session.unlock(owner)
      invalidate()
      diagnostic(if (error is TimeoutCancellationException) "prompt_lock_timeout" else "prompt_lock_failed", nowMs() - started)
      throw error
    }
    try {
      cached()?.takeIf { it }?.let { return true }
      // The caller owns the independent 120 s user-consent deadline.
      val result = prompt()
      currentCoroutineContext().ensureActive()
      synchronized(stateLock) { granted = result; checkedAt = nowMs() }
      return result
    } catch (error: Throwable) { invalidate(); throw error }
    finally { session.unlock(owner) }
  }
}
