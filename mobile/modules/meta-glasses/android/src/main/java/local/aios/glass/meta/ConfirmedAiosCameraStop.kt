package local.aios.glass.meta

import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

/** A successful stop command alone is insufficient: require DAT's terminal state within one budget. */
internal suspend fun confirmedAiosCameraStop(stop: suspend () -> Unit, awaitStopped: suspend () -> Unit): Boolean =
    withTimeoutOrNull(2_500) {
      runCatching { stop() }
      currentCoroutineContext().ensureActive()
      awaitStopped()
      currentCoroutineContext().ensureActive()
      true
    } == true
