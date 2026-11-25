package local.aios.glass.meta

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Assert.*
import org.junit.Test

class PermissionStateTest {
  @Test fun concurrentChecksUseOneSdkSessionAndSnapshotsNeverQuery() = runTest {
    var calls = 0
    val state = PermissionState({ calls++; delay(100); true }, { testScheduler.currentTime }, probeDispatcher = StandardTestDispatcher(testScheduler))
    repeat(100) { assertFalse(state.granted) }
    assertEquals(0, calls)
    assertTrue((1..100).map { async { state.check() } }.awaitAll().all { it })
    assertEquals(1, calls)
    repeat(100) { assertTrue(state.granted) }
    assertEquals(1, calls)
  }
  @Test fun expiredPermissionIsRecheckedAndRevocationIsVisible() = runTest {
    var allowed = true
    var now = 0L
    val state = PermissionState({ allowed }, { now }, probeDispatcher = StandardTestDispatcher(testScheduler))
    assertTrue(state.check())
    allowed = false
    now = 5_001
    assertFalse(state.check())
    assertFalse(state.granted)
  }
  @Test fun authorizationPromptsAreSerializedWithQueries() = runTest {
    var queries = 0
    var prompts = 0
    val state = PermissionState({ queries++; delay(10); false }, { testScheduler.currentTime }, probeDispatcher = StandardTestDispatcher(testScheduler))
    val results = (1..20).map { async { state.request { prompts++; delay(100); true } } }.awaitAll()
    assertTrue(results.all { it })
    assertEquals(1, queries)
    assertEquals(1, prompts)
    assertTrue(state.granted)
  }
  @Test fun failedQueryCannotGrantOrPoisonLaterRetry() = runTest {
    var failed = true
    val state = PermissionState({ if (failed) error("SDK_UNAVAILABLE") else false }, { 0L }, probeDispatcher = StandardTestDispatcher(testScheduler))
    try { state.check(); fail("must fail") } catch (_: IllegalStateException) { }
    assertFalse(state.granted)
    failed = false
    assertFalse(state.check())
  }
  @Test fun expiredGrantTimeoutFailsClosedAndLateResultCannotRestoreIt() = runTest {
    var calls = 0
    val state = PermissionState({ if (++calls > 1) delay(3000); true }, { testScheduler.currentTime },
      probeDispatcher = StandardTestDispatcher(testScheduler))
    assertTrue(state.check())
    testScheduler.advanceTimeBy(5001)
    val result = runCatching { state.check() }
    assertEquals(false, result.getOrThrow())
    assertFalse(state.granted)
    testScheduler.advanceTimeBy(3001)
    assertFalse("abandoned probe restored stale grant", state.granted)
  }

  @Test fun parentTimeoutPropagatesInsteadOfBecomingPermissionDenial() = runTest {
    val state = PermissionState({ delay(3000); true }, { testScheduler.currentTime },
      probeDispatcher = StandardTestDispatcher(testScheduler))
    val result = runCatching { kotlinx.coroutines.withTimeout(100) { state.check() } }
    assertTrue(result.exceptionOrNull() is kotlinx.coroutines.TimeoutCancellationException)
    assertFalse(state.granted)
    testScheduler.advanceTimeBy(3001)
    assertFalse(state.granted)
  }

}
