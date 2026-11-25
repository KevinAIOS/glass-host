package local.aios.glass.meta

import com.meta.wearable.dat.camera.Stream
import com.meta.wearable.dat.camera.types.StreamState
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first

internal suspend fun Stream.awaitCameraReady() = state.awaitCameraReady()

internal suspend fun StateFlow<StreamState>.awaitCameraReady() {
  val current = dropWhile { it == StreamState.STOPPED }.first {
    it == StreamState.STREAMING || it == StreamState.STOPPED || it == StreamState.CLOSED
  }
  check(current == StreamState.STREAMING) { "Glasses stopped before camera became ready" }
}
