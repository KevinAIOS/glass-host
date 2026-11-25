package local.aios.glass.meta

import com.meta.wearable.dat.camera.types.StreamState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class LegacySessionStatesTest {
  @Test fun initialStoppedWaitsForStreaming() = runTest {
    val state = MutableStateFlow(StreamState.STOPPED)
    val ready = async(start = CoroutineStart.UNDISPATCHED) { state.awaitCameraReady() }
    assertFalse(ready.isCompleted)
    state.value = StreamState.STREAMING
    ready.await()
  }

  @Test fun closedBeforeReadyFails() = runTest {
    val state = MutableStateFlow(StreamState.STOPPED)
    val ready = async(start = CoroutineStart.UNDISPATCHED) { runCatching { state.awaitCameraReady() } }
    state.value = StreamState.CLOSED
    val error = ready.await().exceptionOrNull()
    assertTrue(error is IllegalStateException)
    assertTrue(error?.message?.contains("stopped") == true)
  }
}
