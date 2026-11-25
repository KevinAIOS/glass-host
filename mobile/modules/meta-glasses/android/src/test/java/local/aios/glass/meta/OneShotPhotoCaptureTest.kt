package local.aios.glass.meta

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class OneShotPhotoCaptureTest {
  @Test fun twentyPhotosNeverReuseASession() = runTest {
    val events = mutableListOf<String>()
    var number = 0
    val runner = OneShotPhotoCapture(open = {
      val id = ++number
      events += "open:$id"
      object : OneShotPhotoCapture.Session<Int> {
        var used = false
        override suspend fun awaitReady() { delay(1); events += "ready:$id" }
        override suspend fun capture(): Int {
          check(!used) { "This legacy SDK hangs on reuse" }
          used = true
          events += "capture:$id"
          return id
        }
        override suspend fun close() { delay(10); events += "closed:$id" }
      }
    })
    repeat(20) { assertEquals(it + 1, runner.capture()) }
    assertEquals((1..20).flatMap { listOf("open:$it", "ready:$it", "capture:$it", "closed:$it") }, events)
  }

  @Test fun doubleTapDoesNotOpenAnotherSessionOrFireAnotherShutter() = runTest {
    val gate = CompletableDeferred<Unit>()
    var opens = 0
    var shutters = 0
    val runner = OneShotPhotoCapture(open = {
      opens++
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() { gate.await() }
        override suspend fun capture(): Int { shutters++; return 7 }
        override suspend fun close() {}
      }
    })
    val first = async(start = CoroutineStart.UNDISPATCHED) { runner.capture() }
    try { runner.capture(); fail("Duplicate request accepted") } catch (_: OneShotPhotoCapture.Busy) {}
    assertEquals(1, opens)
    assertEquals(0, shutters)
    gate.complete(Unit)
    assertEquals(7, first.await())
    assertEquals(1, shutters)
  }

  @Test fun timeoutClosesExactlyOnceAndDoesNotRetryTheShutter() = runTest {
    var shutters = 0
    var closes = 0
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() {}
        override suspend fun capture(): Int { shutters++; awaitCancellation() }
        override suspend fun close() { delay(5); closes++ }
      }
    }, captureTimeoutMs = 100)
    try { runner.capture(); fail("Expected timeout") } catch (_: TimeoutCancellationException) {}
    assertEquals(1, shutters)
    assertEquals(1, closes)
  }

  @Test fun stopDuringReadinessClosesSessionWithoutTakingPhoto() = runTest {
    var shutters = 0
    var closes = 0
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() { awaitCancellation() }
        override suspend fun capture(): Int { shutters++; return 1 }
        override suspend fun close() { delay(5); closes++ }
      }
    })
    val job = launch(start = CoroutineStart.UNDISPATCHED) { runner.capture() }
    job.cancel()
    advanceUntilIdle()
    assertTrue(job.isCancelled)
    assertEquals(0, shutters)
    assertEquals(1, closes)
  }

  @Test fun cancelledCaptureCannotDeliverLatePhotoAndNextRequestCanRun() = runTest {
    val photo = CompletableDeferred<Int>()
    var closes = 0
    var delivered = 0
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() {}
        override suspend fun capture(): Int = photo.await()
        override suspend fun close() { delay(5); closes++ }
      }
    })
    val job = launch(start = CoroutineStart.UNDISPATCHED) { runner.capture(); delivered++ }
    job.cancel()
    advanceUntilIdle()
    photo.complete(42)
    advanceUntilIdle()
    assertEquals(0, delivered)
    assertEquals(42, runner.capture())
    assertEquals(2, closes)
  }

  @Test fun successfulResultWaitsForConfirmedClose() = runTest {
    val closed = CompletableDeferred<Unit>()
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() {}
        override suspend fun capture(): Int = 1
        override suspend fun close() { closed.await() }
      }
    })
    val result = async(start = CoroutineStart.UNDISPATCHED) { runner.capture() }
    assertFalse(result.isCompleted)
    try { runner.capture(); fail("Opened a session before close") } catch (_: OneShotPhotoCapture.Busy) {}
    closed.complete(Unit)
    assertEquals(1, result.await())
  }

  @Test fun captureErrorIsPreservedWhenCloseAlsoFails() = runTest {
    val original = IOException("capture failed")
    val closing = IOException("close failed")
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() {}
        override suspend fun capture(): Int = throw original
        override suspend fun close() { throw closing }
      }
    })
    try { runner.capture(); fail("Expected failure") } catch (error: IOException) {
      // Coroutine stack-trace recovery can copy an exception and retain the original as its cause.
      assertEquals(original.message, error.message)
      val causes = generateSequence<Throwable>(error) { it.cause }.toList()
      assertTrue(causes.any { it === original })
      assertTrue(causes.flatMap { it.suppressed.toList() }.any { it.message == closing.message })
    }
  }

  @Test fun readinessFailureClosesWithoutTakingPhoto() = runTest {
    var closed = false
    var captured = false
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() { throw IOException("device disconnected") }
        override suspend fun capture(): Int { captured = true; return 1 }
        override suspend fun close() { closed = true }
      }
    })
    try { runner.capture(); fail("Expected failure") } catch (_: IOException) {}
    assertTrue(closed)
    assertFalse(captured)
  }

  @Test fun closeTimeoutDoesNotReportSuccess() = runTest {
    val runner = OneShotPhotoCapture(open = {
      object : OneShotPhotoCapture.Session<Int> {
        override suspend fun awaitReady() {}
        override suspend fun capture(): Int = 1
        override suspend fun close() { awaitCancellation() }
      }
    }, closeTimeoutMs = 100)
    try { runner.capture(); fail("Reported success before close") } catch (_: TimeoutCancellationException) {}
  }
}
