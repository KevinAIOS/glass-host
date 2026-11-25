package local.aios.glass.meta

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Serialization for the existing single camera session, including asynchronous DAT recovery. */
internal class CameraSessionLifecycle {
  private val lock = Mutex()
  suspend fun <T> serial(work: suspend () -> T): T = lock.withLock { work() }

  suspend fun <T> openOrReuse(current: () -> T?, create: suspend () -> T): T = serial { current() ?: create() }

  suspend fun <T> ifCurrent(expected: T?, current: () -> T?, work: suspend () -> Unit) = serial {
    if (current() === expected) work()
  }

  suspend fun <T> replace(expected: T?, current: () -> T?, live: () -> Boolean,
                         close: suspend () -> Unit, open: suspend () -> Unit): Boolean = serial {
    if (current() !== expected || !live()) return@serial false
    close()
    currentCoroutineContext().ensureActive()
    if (!live()) return@serial false
    open()
    true
  }
}
