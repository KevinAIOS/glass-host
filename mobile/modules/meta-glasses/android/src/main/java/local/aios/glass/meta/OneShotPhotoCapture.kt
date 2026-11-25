package local.aios.glass.meta

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/** A photo owns a fresh SDK session until its close has completed. No automatic shutter retries. */
internal class OneShotPhotoCapture<T>(
    private val open: () -> Session<T>,
    private val captureTimeoutMs: Long = 25_000,
    private val closeTimeoutMs: Long = 5_000,
) {
  interface Session<T> {
    suspend fun awaitReady()
    suspend fun capture(): T
    suspend fun close()
  }

  class Busy : IllegalStateException("A photo is already being captured")
  private val lock = Mutex()

  suspend fun capture(): T {
    if (!lock.tryLock()) throw Busy()
    var session: Session<T>? = null
    var failure: Throwable? = null
    try {
      return withTimeout(captureTimeoutMs) {
        val current = open()
        session = current
        current.awaitReady()
        current.capture()
      }
    } catch (error: Throwable) {
      failure = error
      throw error
    } finally {
      try {
        session?.let { current ->
          withContext(NonCancellable) { withTimeout(closeTimeoutMs) { current.close() } }
        }
      } catch (closeError: Throwable) {
        if (failure != null) failure.addSuppressed(closeError) else throw closeError
      } finally {
        lock.unlock()
      }
    }
  }
}
