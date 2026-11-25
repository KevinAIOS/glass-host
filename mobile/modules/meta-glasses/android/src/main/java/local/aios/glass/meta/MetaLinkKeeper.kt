package local.aios.glass.meta

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** A link lease this app holds on the glasses; [release] gives it back. */
internal fun interface LinkLease { fun release() }

/** Waits before re-leasing a dropped link: 2 s, 5 s, 15 s, 30 s, then every 60 s. */
internal val LINK_RETRY_DELAYS_MS = longArrayOf(2_000, 5_000, 15_000, 30_000, 60_000)
internal fun linkRetryDelayMs(attempt: Int): Long = LINK_RETRY_DELAYS_MS[attempt.coerceIn(0, LINK_RETRY_DELAYS_MS.lastIndex)]

/**
 * Keeps the selected glasses' DAT link leased by this app.
 *
 * DAT holds one persistent LOW link lease per device, taken once when the device is discovered.
 * When the glasses sever that link (10-08 18:42:44: camera closed, "closed remotely. type=BleL2Cap",
 * "[ACDC]MetaWearable handleConnectionFailure ... closing..."), the lease ends and DAT never takes a
 * new one: the device stays DISCONNECTED in this process while Meta AI shows it connected, and only
 * a process restart (a fresh DAT discovery) brought it back.
 *
 * So once the selected device has been linked and drops, this takes a fresh lease with backoff until
 * the link is back, and [reattach] (「重新检查」) takes one at once. A lease that brought the link back
 * is kept: releasing it would leave nothing holding the link.
 */
internal class MetaLinkKeeper(
  private val scope: CoroutineScope,
  private val linked: (String) -> Boolean,
  private val lease: (String) -> LinkLease?,
  private val log: (String) -> Unit = {},
) {
  private var selected: String? = null
  private var wasLinked = false
  private var held: LinkLease? = null
  private var retry: Job? = null
  private var attempt = 0

  fun select(id: String?) {
    if (id != selected) {
      cancelRetry(); release()
      selected = id; wasLinked = false; attempt = 0
    }
    check()
  }

  /** Called on every DAT device or metadata change, and after each retry. */
  fun check() {
    val id = selected ?: return cancelRetry()
    if (linked(id)) { wasLinked = true; attempt = 0; cancelRetry(); return }
    // A fresh DAT discovery takes its own lease; only a link that dropped needs ours.
    if (!wasLinked || retry?.isActive == true) return
    val wait = linkRetryDelayMs(attempt)
    retry = scope.launch {
      delay(wait)
      if (selected != id) return@launch
      retry = null
      if (!linked(id)) { attempt++; renew(id, "dropped") }
      check()
    }
  }

  /** 「重新检查」: lease the link again now instead of waiting for the backoff. True when a lease is held. */
  fun reattach(): Boolean {
    val id = selected ?: return false
    cancelRetry(); attempt = 0
    if (!linked(id)) { wasLinked = true; renew(id, "reattach") }
    check()
    return held != null
  }

  fun close() { cancelRetry(); release(); selected = null }

  private fun renew(id: String, reason: String) {
    release()
    held = try { lease(id) } catch (error: Throwable) { log("link_lease_failed id=$id reason=$reason error=$error"); null }
    log("link_lease id=$id reason=$reason attempt=$attempt leased=${held != null}")
  }

  private fun release() {
    val current = held ?: return
    held = null
    runCatching { current.release() }
  }

  private fun cancelRetry() { retry?.cancel(); retry = null }
}
