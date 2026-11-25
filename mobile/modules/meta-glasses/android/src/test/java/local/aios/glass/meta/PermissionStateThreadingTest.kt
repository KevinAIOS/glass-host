package local.aios.glass.meta

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.Assert.*
import org.junit.Test

/** Real PermissionState with a blocking SDK stand-in; no Android device or DAT session. */
@OptIn(ExperimentalCoroutinesApi::class)
class PermissionStateThreadingTest {
  private fun withUi(work: (CoroutineScope) -> Unit) {
    val ui = Executors.newSingleThreadExecutor { task -> Thread(task, "permission-test-ui") }.asCoroutineDispatcher()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    Dispatchers.setMain(ui)
    try { work(scope) }
    finally { scope.cancel(); Dispatchers.resetMain(); ui.close() }
  }

  @Test fun blockingSdkCheckLeavesUiResponsive() = withUi { scope -> runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1); val uiEvent = CountDownLatch(1)
    var queryThread = ""
    val state = PermissionState({
      queryThread = Thread.currentThread().name
      entered.countDown()
      check(release.await(5, TimeUnit.SECONDS)) { "probe release missing" }
      true
    }, { 0L })
    val checking = scope.async { state.check() }
    try {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      scope.launch { uiEvent.countDown() }
      val responsive = uiEvent.await(250, TimeUnit.MILLISECONDS)
      assertFalse(state.granted)
      assertFalse(checking.isCompleted)
      release.countDown()
      assertTrue(checking.await())
      assertTrue("UI event was blocked by the SDK probe", responsive)
      assertNotEquals("permission-test-ui", queryThread)
    } finally { release.countDown(); checking.join() }
  } }

  @Test fun requestProbeLeavesUiResponsiveAndPermissionPromptStaysOnMain() = withUi { scope -> runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1); val uiEvent = CountDownLatch(1)
    var promptThread = ""
    val state = PermissionState({
      entered.countDown()
      check(release.await(5, TimeUnit.SECONDS)) { "probe release missing" }
      false
    }, { 0L })
    val requesting = scope.async { state.request { promptThread = Thread.currentThread().name; true } }
    try {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      scope.launch { uiEvent.countDown() }
      val responsive = uiEvent.await(250, TimeUnit.MILLISECONDS)
      assertEquals("", promptThread)
      release.countDown()
      assertTrue(requesting.await())
      assertTrue("UI event was blocked before the permission prompt", responsive)
      assertEquals("permission-test-ui", promptThread)
    } finally { release.countDown(); requesting.join() }
  } }

  @Test fun cancelledBlockingProbeCannotCommitLateGrantOrOverlapItsSuccessor() = withUi { scope -> runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1)
    val calls = AtomicInteger(); val active = AtomicInteger(); val maximum = AtomicInteger()
    val state = PermissionState({
      val call = calls.incrementAndGet()
      val inFlight = active.incrementAndGet()
      maximum.updateAndGet { maxOf(it, inFlight) }
      try {
        if (call == 1) {
          entered.countDown()
          check(release.await(5, TimeUnit.SECONDS)) { "probe release missing" }
          true
        } else false
      } finally { active.decrementAndGet() }
    }, { 0L })
    val first = scope.async { state.check() }
    var successor: Deferred<Boolean>? = null
    try {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      first.cancel()
      successor = async(Dispatchers.Default) { state.check() }
      delay(50)
      assertEquals(1, calls.get())
      assertEquals(1, active.get())
      assertFalse(state.granted)
      release.countDown()
      first.join()
      assertTrue(first.isCancelled)
      assertFalse("cancelled SDK result was cached as a grant", successor.await())
      assertFalse(state.granted)
      assertEquals(2, calls.get())
      assertEquals(1, maximum.get())
    } finally { release.countDown(); first.join(); successor?.join() }
  } }

  @Test fun cancelledRequestProbeCannotOpenPermissionActivityOrCacheItsLateResult() = withUi { scope -> runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1); val calls = AtomicInteger(); val prompts = AtomicInteger()
    val state = PermissionState({
      if (calls.incrementAndGet() == 1) {
        entered.countDown()
        check(release.await(5, TimeUnit.SECONDS)) { "probe release missing" }
      }
      false
    }, { 0L })
    val requesting = scope.async { state.request { prompts.incrementAndGet(); true } }
    try {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      requesting.cancel()
      release.countDown()
      requesting.join()
      assertTrue(requesting.isCancelled)
      assertEquals(0, prompts.get())
      assertFalse(state.granted)
      assertFalse(state.check())
      assertEquals(2, calls.get())
    } finally { release.countDown(); requesting.join() }
  } }

  @Test fun cancelledProbeAlreadyOnIoCannotCacheALateGrant() = runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1); val calls = AtomicInteger()
    val state = PermissionState({
      if (calls.incrementAndGet() == 1) {
        entered.countDown()
        check(release.await(5, TimeUnit.SECONDS)) { "probe release missing" }
        true
      } else false
    }, { 0L })
    val checking = async(Dispatchers.IO) { state.check() }
    try {
      assertTrue(entered.await(2, TimeUnit.SECONDS))
      checking.cancel()
      release.countDown()
      checking.join()
      assertTrue(checking.isCancelled)
      assertFalse("same-dispatcher cancellation cached a late grant", state.granted)
      assertFalse(state.check())
      assertEquals(2, calls.get())
    } finally { release.countDown(); checking.join() }
  }

  @Test fun queryErrorPropagatesWithoutCachingAndRetrySeesRevocation() = runBlocking {
    var now = 0L; var calls = 0
    val problem = IllegalStateException("SDK_PROBE_FAILED")
    val state = PermissionState({
      when (++calls) { 1 -> true; 2 -> throw problem; else -> false }
    }, { now })
    assertTrue(state.check())
    now = 5_001
    try { state.request { fail("query errors must not open a prompt"); true }; fail("probe error must propagate") }
    catch (error: IllegalStateException) { assertSame(problem, error) }
    assertFalse(state.check())
    assertFalse(state.granted)
    assertEquals(3, calls)
  }

  @Test fun deniedPromptAndExpiredGrantStillRequireTheRealProbe() = withUi { scope -> runBlocking {
    var now = 0L; var allowed = false; var calls = 0
    val state = PermissionState({ calls++; allowed }, { now })
    assertFalse(scope.async { state.request { false } }.await())
    assertFalse(state.granted)
    now = 5_001; allowed = true
    assertTrue(scope.async { state.check() }.await())
    now = 10_002; allowed = false
    assertFalse(scope.async { state.check() }.await())
    assertFalse(state.granted)
    assertEquals(3, calls)
  } }
  @Test fun blockedNativeProbeTimesOutWithoutWaitingForItsThreadOrStartingAnother() = runBlocking {
    val entered = CountDownLatch(1); val release = CountDownLatch(1); val exited = CountDownLatch(1)
    val calls = AtomicInteger()
    val state = PermissionState({
      if (calls.incrementAndGet() == 1) {
        entered.countDown()
        try { check(release.await(5, TimeUnit.SECONDS)); true } finally { exited.countDown() }
      } else false
    }, { System.nanoTime() / 1_000_000 }, budgetMs = 100)
    try {
      val started = System.nanoTime()
      val waiting = async { runCatching { state.check() } }
      withContext(Dispatchers.IO) { assertTrue(entered.await(2, TimeUnit.SECONDS)) }
      assertEquals(false, waiting.await().getOrThrow())
      assertTrue("caller waited for blocking DAT", (System.nanoTime() - started) / 1_000_000 < 1500)
      assertFalse(state.granted)
      assertFalse(state.check())
      assertEquals("timed-out native probe must remain single-flight", 1, calls.get())
      release.countDown()
      assertTrue(exited.await(2, TimeUnit.SECONDS))
      assertFalse(state.granted)
      assertFalse(state.check())
      assertEquals(2, calls.get())
    } finally { release.countDown() }
  }

  @Test fun failedExpiredRefreshImmediatelyRemovesPreviousGrant() = runBlocking {
    var now = 0L; var fail = false
    val state = PermissionState({ if (fail) error("SDK_FAILED") else true }, { now })
    assertTrue(state.check())
    fail = true; now = 5001
    assertTrue(runCatching { state.check() }.isFailure)
    assertFalse("failed refresh retained a stale grant", state.granted)
  }

  @Test fun checkBudgetIncludesLockHeldByIndependentUserPrompt() = runBlocking {
    var now = 0L
    val promptEntered = CompletableDeferred<Unit>(); val releasePrompt = CompletableDeferred<Unit>()
    val calls = AtomicInteger()
    val state = PermissionState({ calls.incrementAndGet(); false }, { now }, budgetMs = 100)
    val request = async { state.request { promptEntered.complete(Unit); releasePrompt.await(); true } }
    promptEntered.await()
    now = 5001
    try {
      assertFalse(state.check())
      assertFalse(state.granted)
      assertEquals("query overlapped user authorization session", 1, calls.get())
      assertFalse("status deadline cancelled the independent user prompt", request.isCompleted)
    } finally { releasePrompt.complete(Unit) }
    assertTrue(request.await())
  }

}
