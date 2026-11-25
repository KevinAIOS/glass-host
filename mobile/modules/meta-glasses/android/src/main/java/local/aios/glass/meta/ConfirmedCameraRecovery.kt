package local.aios.glass.meta

/** Only explicit DAT terminal evidence can authorize replacing the existing camera session. */
internal enum class CameraRecoveryProof {
  SDK_CRITICAL_ERROR,
  STREAM_STOPPED_AFTER_START,
  STREAM_CLOSED_AFTER_START,
  DEVICE_STOPPED_AFTER_START,
}

/** A frame wait timeout and a temporary service lookup error deliberately have no terminal proof. */
internal enum class CameraRecoverySignal {
  STREAM_STARTING,
  STREAM_STARTED,
  STREAMING,
  STREAM_STOPPED,
  STREAM_CLOSED,
  DEVICE_STARTED,
  DEVICE_STOPPED,
  SDK_CRITICAL_ERROR,
  TEMPORARY_SERVICE_MISSING,
  FRAME_WAIT_EXPIRED,
}

internal class ConfirmedCameraFailure internal constructor(
  val generation: Long,
  val proof: CameraRecoveryProof,
  message: String,
) : CameraFrameUnavailable(message)

/**
 * A recovery gate for MetaCamera's existing lifecycle lock, not another camera owner.
 * Calls are serialized by that owner. A replacement carries the used budget forward; only a valid
 * newly received frame rearms it. Merely reaching STARTED/STREAMING never does.
 */
internal class ConfirmedCameraRecovery {
  private var generation: Long? = null
  private var streamStarted = false
  private var deviceStarted = false
  private var recoveryUsed = false
  private var blocked = false
  private var terminal: ConfirmedCameraFailure? = null

  /** Register an actual new stream. This must not grant another retry after a failed replacement. */
  fun begin(generation: Long) {
    if (this.generation == generation) return
    this.generation = generation
    streamStarted = false
    deviceStarted = false
    terminal = null
    blocked = false
  }

  /** Return terminal evidence for the current stream, or null without changing the recovery budget. */
  fun observe(generation: Long, signal: CameraRecoverySignal): ConfirmedCameraFailure? {
    if (this.generation != generation) return null
    val proof = when (signal) {
      CameraRecoverySignal.STREAM_STARTING,
      CameraRecoverySignal.STREAM_STARTED,
      CameraRecoverySignal.STREAMING -> { streamStarted = true; null }
      CameraRecoverySignal.DEVICE_STARTED -> { deviceStarted = true; null }
      CameraRecoverySignal.STREAM_STOPPED ->
        CameraRecoveryProof.STREAM_STOPPED_AFTER_START.takeIf { streamStarted }
      CameraRecoverySignal.STREAM_CLOSED ->
        CameraRecoveryProof.STREAM_CLOSED_AFTER_START.takeIf { streamStarted }
      CameraRecoverySignal.DEVICE_STOPPED ->
        CameraRecoveryProof.DEVICE_STOPPED_AFTER_START.takeIf { deviceStarted }
      CameraRecoverySignal.SDK_CRITICAL_ERROR -> CameraRecoveryProof.SDK_CRITICAL_ERROR
      CameraRecoverySignal.TEMPORARY_SERVICE_MISSING,
      CameraRecoverySignal.FRAME_WAIT_EXPIRED -> null
    } ?: return null
    return terminal ?: ConfirmedCameraFailure(generation, proof, when (proof) {
      CameraRecoveryProof.SDK_CRITICAL_ERROR -> "CAMERA_SDK_CRITICAL_ERROR"
      CameraRecoveryProof.STREAM_STOPPED_AFTER_START -> "CAMERA_STREAM_STOPPED"
      CameraRecoveryProof.STREAM_CLOSED_AFTER_START -> "CAMERA_STREAM_CLOSED"
      CameraRecoveryProof.DEVICE_STOPPED_AFTER_START -> "CAMERA_SESSION_STOPPED"
    }).also { terminal = it }
  }

  /** Reserve the single retry before enqueueing recovery; duplicate and obsolete callbacks lose. */
  fun claim(generation: Long, failure: CameraFrameUnavailable): Boolean {
    if (!eligible(generation, failure)) return false
    recoveryUsed = true
    return true
  }

  /** Side-effect free: a finishing recovery may hand off a new incident only after a real frame. */
  fun eligible(generation: Long, failure: CameraFrameUnavailable): Boolean =
    this.generation == generation && !recoveryUsed && !blocked && failure is ConfirmedCameraFailure &&
      failure.generation == generation && terminal === failure

  /** Called only on a validated new raw frame, never on a cached snapshot or a state transition. */
  fun validFrame(generation: Long): Boolean {
    if (this.generation != generation) return false
    recoveryUsed = false
    terminal = null
    blocked = false
    return true
  }

  /** Permission/resource errors explain a stop but cannot be repaired by replacing the session. */
  fun block(generation: Long) {
    if (this.generation == generation) blocked = true
  }

  /** Explicit owner stop or device selection change invalidates every queued old callback. */
  fun cancel() {
    generation = null
    streamStarted = false
    deviceStarted = false
    recoveryUsed = false
    terminal = null
    blocked = false
  }
}
