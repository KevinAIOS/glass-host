package local.aios.glass.meta

import android.content.Context
import android.graphics.*
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.SystemClock
import android.util.AtomicFile
import android.util.Log
import androidx.exifinterface.media.ExifInterface
import com.meta.wearable.dat.camera.Camera
import com.meta.wearable.dat.camera.Stream
import com.meta.wearable.dat.camera.addCamera
import com.meta.wearable.dat.camera.types.*
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.selectors.SpecificDeviceSelector
import com.meta.wearable.dat.core.session.DeviceSession
import com.meta.wearable.dat.core.session.DeviceSessionState
import com.meta.wearable.dat.core.types.LinkState
import com.meta.wearable.dat.core.types.DeviceIdentifier
import com.meta.wearable.dat.core.types.DeviceSessionError
import com.meta.wearable.dat.core.types.DonState
import com.meta.wearable.dat.core.types.Permission
import com.meta.wearable.dat.core.types.PermissionStatus
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.first
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File

/** Phone-owned DAT camera. One selected device, one camera owner, no model or cloud dependency. */
internal class MetaCamera(private val context: Context) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate +
      CoroutineExceptionHandler { _, error -> Log.e("AIOS:Meta", "camera_background_failed", error) })
  private val lock = Mutex()
  private val streamLock = CameraSessionLifecycle()
  private val confirmedRecovery = ConfirmedCameraRecovery()
  private data class SnapshotFrame(val bytes: ByteArray, val width: Int, val height: Int)
  private val frames = FreshVideoFrame<SnapshotFrame>({ SystemClock.elapsedRealtime() })
  private var deviceSession: DeviceSession? = null
  // Retain an unconfirmed stopped session so pause can retry and never report a timeout as success.
  private var unconfirmedStoppedDevice: DeviceSession? = null
  private fun requireAiosRunning() {
    check(!AiosMetaPause.isPaused(context)) { "AIOS_PAUSED" }
    if (unconfirmedStoppedDevice?.state?.value == DeviceSessionState.STOPPED) unconfirmedStoppedDevice = null
    check(unconfirmedStoppedDevice == null) { "AIOS_CAMERA_STOP_UNCONFIRMED" }
  }
  suspend fun suspendForAiosPause() = withContext(Dispatchers.Main.immediate) {
    stop(null, "aios_pause", "user_paused")
    streamLock.serial {
      val pending = unconfirmedStoppedDevice
      if (pending != null) {
        val confirmed = withContext(Dispatchers.IO) {
          confirmedAiosCameraStop({ pending.stop() }, { pending.state.first { it == DeviceSessionState.STOPPED } })
        }
        if (confirmed) unconfirmedStoppedDevice = null
      }
      check(unconfirmedStoppedDevice == null && session == null && camera == null && deviceSession == null && media == null) {
        "AIOS_CAMERA_STOP_UNCONFIRMED"
      }
    }
  }
  private var preparationOwner: String? = null
  private var preparationJob: Job? = null
  private var camera: Camera? = null
  private var session: Stream? = null
  private var videoJob: Job? = null
  private var audioJob: Job? = null
  private var stateJob: Job? = null
  private var deviceStateJob: Job? = null
  private var errorJob: Job? = null
  private var deviceErrorJob: Job? = null
  private var recoveryJob: Job? = null
  private var continuousLease = false
  private var recoveryStartedAt: Long? = null
  private var cameraGeneration = 0L
  private var cameraFps = SEEING_FPS
  private var recoveryBlockedReason: String? = null
  private var idleJob: Job? = null
  private var captureJob: Job? = null
  private var firstPacketProbeJob: Job? = null
  private class FirstPacketRun(val timing: FirstPacketProbe) {
    val done = CompletableDeferred<Unit>()
    var stream: Stream? = null
    var generation: Long? = null
    var confirmedBroken = false
    val owner = "debug.first-packet:${timing.request.probeId}"
  }
  private var media: MetaMediaSession? = null
  private val completedMedia = LinkedHashMap<String, Pair<String, Deferred<Map<String, Any?>>>>()
  var frameEvents: (Map<String, Any?>) -> Unit = {}
  var mediaEvents: (Map<String, Any?>) -> Unit = {}
  private var owner: String? = null
  private var epoch = 0L
  private var selectionRevision = 0L
  var selected: String? = null
    private set

  init { MetaStreamAudio.attachFirstPacketProbe(context, this, ::startFirstPacketProbe) }

  /** Separate debug operation: never consumes a user snapshot, stores an image, or enables recovery. */
  private fun startFirstPacketProbe(request: FirstPacketProbeRequest): Map<String, Any?> {
    requireAiosRunning()
    val timing = FirstPacketProbe(request, SystemClock.elapsedRealtime())
    val rejection = firstPacketProbeRejection(
        (context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0,
        session == null && camera == null && deviceSession == null, owner, continuousLease,
        !scope.isActive || media != null || captureJob?.isActive == true || recoveryJob?.isActive == true ||
            firstPacketProbeJob?.isActive == true || idleJob?.isActive == true || lock.isLocked)
    if (rejection != null) return timing.snapshot("rejected", "rejected", rejection)
    if (!lock.tryLock()) return timing.snapshot("rejected", "rejected", "CAMERA_BUSY")
    val run = FirstPacketRun(timing)
    owner = run.owner
    val accepted = timing.snapshot("accepted", "accepted")
    MetaStreamAudio.reportFirstPacketProbe(accepted)
    val job = scope.launch(start = CoroutineStart.LAZY) {
      var status = "error"
      var error: String? = null
      try {
        withTimeout(FIRST_PACKET_PROBE_TIMEOUT_MS) {
          streamLock.serial {
            check(session == null && camera == null && deviceSession == null && owner == run.owner) { "CAMERA_NOT_COLD" }
            openLocked("first_packet_probe", request.mode, fps = 2, firstPacketProbe = run)
          }
          MetaStreamAudio.reportFirstPacketProbe(timing.snapshot("running", "waiting", generation = run.generation))
          run.done.await()
        }
        status = "complete"
      } catch (_: TimeoutCancellationException) { status = "timeout"; error = "FIRST_PACKET_TIMEOUT" }
      catch (cancelled: CancellationException) { status = "cancelled"; error = "FIRST_PACKET_CANCELLED"; throw cancelled }
      catch (failure: Exception) {
        error = failure.message?.takeIf { it.matches(Regex("[A-Z0-9_]{1,80}")) } ?: "FIRST_PACKET_PROBE_FAILED"
      } finally {
        timing.finish()
        var released = false
        var keptWarm = false
        try {
          withContext(NonCancellable) {
            streamLock.serial {
              // Keep the same SCO-aware lease as a normal one-shot, even on timeout/error.
              // The debug owner stays reserved: encoded packets must never feed a normal snapshot.
              val active = session
              val owned = owner == run.owner && (active == null ||
                  (active === run.stream && cameraGeneration == run.generation))
              val healthy = active != null && active.state.value in WARM_STREAM_STATES &&
                  deviceSession?.state?.value == DeviceSessionState.STARTED && !run.confirmedBroken
              when (firstPacketProbeCleanup(owned, active != null, healthy)) {
                FirstPacketProbeCleanup.KEEP_WARM -> {
                  idleAfter(WARM_IDLE_MS, holdWhileInputActive = true)
                  keptWarm = true
                }
                FirstPacketProbeCleanup.CLOSE -> closeLocked("first_packet_probe", "probe_unusable")
                FirstPacketProbeCleanup.LEAVE_UNRELATED -> Unit
              }
              released = session == null && camera == null && deviceSession == null
            }
          }
        } finally {
          owner = firstPacketProbeOwnerAfterCleanup(owner, run.owner, keptWarm)
          firstPacketProbeJob = null
          lock.unlock()
          MetaStreamAudio.reportFirstPacketProbe(timing.snapshot("result", status, error, run.generation, released, keptWarm))
        }
      }
    }
    firstPacketProbeJob = job
    job.start()
    return accepted
  }

  suspend fun select(id: String?) = withContext(Dispatchers.Main.immediate) {
    // Null is always allowed to release selection, including while AIOS is paused.
    if (id != null) check(!AiosMetaPause.isPaused(context)) { "AIOS_PAUSED" }
    val revision = ++selectionRevision
    val stoppedEpoch = epoch + 1 // stop(null) invalidates capture immediately, before its first wait.
    stop(null, "select", "device_changed")
    if (revision != selectionRevision) {
      if (id == null) return@withContext false // Its cleanup ran; never clear a newer selection.
      error("CANCELLED")
    }
    if (id != null) {
      check(!AiosMetaPause.isPaused(context)) { "AIOS_PAUSED" }
      // A pause/another stop that happened during DAT cleanup invalidates this old selection
      // even if an explicit resume has already cleared the durable pause switch.
      check(epoch == stoppedEpoch) { "CANCELLED" }
    }
    selected = id
    true
  }

  private fun requireCompatibleDevice() {
    val id = selected ?: error("NOT_CONNECTED")
    val key = Wearables.devices.value.firstOrNull { it.identifier == id } ?: error("NOT_CONNECTED")
    val metadata = Wearables.devicesMetadata[key]?.value
    FirmwareCompatibility.requireCapture(metadata?.linkState == LinkState.CONNECTED, metadata?.compatibility?.name)
  }

  /** Prepare the device transport only. Camera and microphone APIs are deliberately absent here. */
  suspend fun prepareDeviceSession(app: String): Boolean = withContext(Dispatchers.Main.immediate) {
    requireAiosRunning()
    require(app.isNotBlank() && app.length <= 256) { "INVALID_OWNER" }
    if (preparationOwner == app) return@withContext deviceSession?.state?.value == DeviceSessionState.STARTED
    if (preparationOwner != null || session != null || camera != null || deviceSession != null ||
        media != null || owner != null || captureJob?.isActive == true || !MetaCameraPermission.state.granted) return@withContext false
    val expectedEpoch = epoch
    val expectedDevice = selected
    val job = currentCoroutineContext()[Job]
    preparationOwner = app
    preparationJob = job
    var prepared = false
    try {
      streamLock.serial {
        if (epoch != expectedEpoch || selected != expectedDevice || preparationOwner != app ||
            session != null || camera != null || deviceSession != null || media != null ||
            owner != null || !MetaCameraPermission.state.granted) return@serial false
        try {
          requireAiosRunning()
          requireCompatibleDevice()
          val startedAt = SystemClock.elapsedRealtime()
          recoveryBlockedReason = null
          val device = createStartedDeviceLocked("device_prepare").device
          currentCoroutineContext().ensureActive()
          requireAiosRunning()
          check(epoch == expectedEpoch && selected == expectedDevice && preparationOwner == app) { "CANCELLED" }
          check(MetaCameraPermission.state.granted) { "PERMISSION_DENIED" }
          requireCompatibleDevice()
          deviceStateJob = scope.launch {
            device.state.collect { state ->
              if (deviceSession === device && session == null && state == DeviceSessionState.STOPPED) {
                scope.launch { releaseDeviceSession(app) }
              }
            }
          }
          prepared = true
          Log.d("AIOS:Meta", "device_session_prepared owner=$app elapsedMs=${SystemClock.elapsedRealtime() - startedAt} cameraAttached=false")
          true
        } catch (error: Throwable) {
          // Retire a cancelled/failed half-started parent before a queued camera can acquire it.
          withContext(NonCancellable) {
            if (preparationOwner == app && session == null && camera == null) closeLocked("device_prepare", "prepare_failed")
          }
          throw error
        }
      }
    } catch (cancelled: CancellationException) { throw cancelled }
    catch (error: Exception) {
      Log.w("AIOS:Meta", "device_session_prepare_failed owner=$app reason=${error.message}")
      false
    } finally {
      if (preparationJob === job) preparationJob = null
      if (!prepared && preparationOwner == app) preparationOwner = null
    }
  }

  /** An old voice turn can release only its unclaimed parent, never an active camera/session owner. */
  suspend fun releaseDeviceSession(app: String) = withContext(Dispatchers.Main.immediate) {
    if (preparationOwner != app) return@withContext
    // A camera request may already be queued on streamLock behind parent startup. It now owns the
    // transport handoff; releasing the old voice token must not cancel that startup underneath it.
    if (owner != null && captureJob?.isActive == true) return@withContext
    val pending = preparationJob
    if (pending != null && pending !== currentCoroutineContext()[Job]) pending.cancelAndJoin()
    streamLock.serial {
      if (preparationOwner != app || session != null || camera != null) return@serial
      try { closeLocked("device_prepare", "voice_owner_released") }
      finally { if (preparationOwner == app) preparationOwner = null }
    }
  }

  /** Metadata/permission changes invalidate preparation without touching an adopted camera. */
  fun checkPreparedDevice() {
    val app = preparationOwner ?: return
    if (!MetaCameraPermission.state.granted || runCatching { requireCompatibleDevice() }.isFailure) {
      scope.launch { releaseDeviceSession(app) }
    }
  }

  /**
   * Continuous perception keeps its existing 2 fps. A cold one-shot snapshot requests 24 fps to reduce
   * first-frame wait; an existing stream is always reused as-is. Recording keeps its requested rate.
   */
  private suspend fun open(caller: String, reason: String, fps: Int = SEEING_FPS,
                           snapshotProbeOwner: String? = null): Stream = streamLock.openOrReuse({requireAiosRunning(); session}) {
    try { openLocked(caller, reason, fps, snapshotProbeOwner = snapshotProbeOwner) }
    catch (error: Throwable) { withContext(NonCancellable) { closeLocked(caller, "open_failed:$reason") }; throw error }
  }

  private data class StartedDevice(val device: DeviceSession, val createdAt: Long, val startedAt: Long)

  /** Shared parent-session startup; adding a camera remains exclusively in openLocked. */
  private suspend fun createStartedDeviceLocked(caller: String,
                                                firstPacketProbe: FirstPacketRun? = null): StartedDevice {
    requireAiosRunning()
    val id = selected ?: error("NOT_CONNECTED")
    val device = Wearables.createSession(SpecificDeviceSelector(DeviceIdentifier(id))).getOrThrow()
    val sessionCreatedAt = SystemClock.elapsedRealtime()
    deviceSession = device
    deviceErrorJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
      device.errors.collect { error ->
        if (deviceSession !== device) return@collect
        Log.e("AIOS:Meta", "camera_dat_error caller=dat_device reason=$error sessionState=${device.state.value} streamState=${session?.state?.value} link=${linkState()} owner=$owner")
        if (firstPacketProbe != null) {
          if (error in setOf(DeviceSessionError.CAPABILITY_DENIED, DeviceSessionError.THERMAL_CRITICAL,
              DeviceSessionError.THERMAL_EMERGENCY, DeviceSessionError.PEAK_POWER_SHUTDOWN,
              DeviceSessionError.BATTERY_CRITICAL, DeviceSessionError.DEVICE_DISCONNECTED,
              DeviceSessionError.NO_ELIGIBLE_DEVICE, DeviceSessionError.SESSION_ENDED_BY_DEVICE,
              DeviceSessionError.DAT_APP_ON_THE_GLASSES_UPDATE_REQUIRED,
              DeviceSessionError.INSUFFICIENT_SDK_VERSION)) firstPacketProbe.confirmedBroken = true
          firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_DEVICE_ERROR"))
          return@collect
        }
        when (error) {
          DeviceSessionError.CAPABILITY_DENIED, DeviceSessionError.THERMAL_CRITICAL,
          DeviceSessionError.THERMAL_EMERGENCY, DeviceSessionError.PEAK_POWER_SHUTDOWN,
          DeviceSessionError.BATTERY_CRITICAL, DeviceSessionError.DEVICE_DISCONNECTED,
          DeviceSessionError.NO_ELIGIBLE_DEVICE, DeviceSessionError.SESSION_ENDED_BY_DEVICE,
          DeviceSessionError.DAT_APP_ON_THE_GLASSES_UPDATE_REQUIRED,
          DeviceSessionError.INSUFFICIENT_SDK_VERSION -> {
            recoveryBlockedReason = error.name
            confirmedRecovery.block(cameraGeneration)
            preparationOwner?.takeIf { session == null }?.let { app ->
              scope.launch { releaseDeviceSession(app) }
            }
          }
          else -> Unit
        }
      }
    }
    requireAiosRunning()
    device.start()
    requireAiosRunning()
    withTimeout(12_000) {
      val state = device.state.first { it == DeviceSessionState.STARTED || it == DeviceSessionState.STOPPED }
      check(state == DeviceSessionState.STARTED) { "CAMERA_SESSION_STOPPED" }
    }
    requireAiosRunning()
    val deviceStartedAt = SystemClock.elapsedRealtime()
    return StartedDevice(device, sessionCreatedAt, deviceStartedAt)
  }

  private suspend fun openLocked(caller: String, reason: String, fps: Int = SEEING_FPS,
                                reuseGrantedPermission: Boolean = false,
                                snapshotProbeOwner: String? = null,
                                firstPacketProbe: FirstPacketRun? = null): Stream {
    requireAiosRunning()
    val openStartedAt = SystemClock.elapsedRealtime()
    firstPacketProbe?.timing?.opening(openStartedAt)
    check(session == null) { "CAMERA_BUSY" }
    requireCompatibleDevice()
    // A confirmed recovery of this device reuses its existing grant, as the successful SDK probe did.
    // First opens still query DAT; revocation/selection/epoch changes cannot take this path.
    check(if (reuseGrantedPermission) MetaCameraPermission.state.granted else MetaCameraPermission.state.check()) { "PERMISSION_DENIED" }
    requireAiosRunning()
    requireCompatibleDevice()
    val id = selected ?: error("NOT_CONNECTED")
    check(Wearables.devices.value.any { it.identifier == id }) { "NOT_CONNECTED" }
    check(preparationOwner == null || recoveryBlockedReason == null) { "CAMERA_SESSION_BLOCKED" }
    recoveryBlockedReason = null
    val preparedDevice = deviceSession?.takeIf {
      preparationOwner != null && it.state.value == DeviceSessionState.STARTED
    }
    val started = if (preparedDevice != null) {
      preparationOwner = null
      deviceStateJob?.cancelAndJoin(); deviceStateJob = null
      Log.d("AIOS:Meta", "device_session_adopted caller=$caller reason=$reason")
      StartedDevice(preparedDevice, openStartedAt, SystemClock.elapsedRealtime())
    } else {
      check(deviceSession == null) { "CAMERA_SESSION_BUSY" }
      createStartedDeviceLocked(caller, firstPacketProbe)
    }
    requireAiosRunning()
    val device = started.device
    val sessionCreatedAt = started.createdAt
    val deviceStartedAt = started.startedAt
    val inStreamAudio = MetaStreamAudio.enabled(context)
    val openingFps = snapshotProbeOwner?.let { MetaStreamAudio.coldSnapshotFps(context, it, continuousLease, COLD_SNAPSHOT_FPS) } ?: fps
    val attached = device.addCamera(MetaStreamAudio.configuration(inStreamAudio, openingFps,
        compressVideo = firstPacketProbe?.timing?.request?.compressed ?: false)).getOrThrow()
    val cameraAttachedAt = SystemClock.elapsedRealtime()
    camera = attached
    val current = attached.stream
    session = current
    val generation = ++cameraGeneration
    firstPacketProbe?.let { it.stream = current; it.generation = generation }
    cameraFps = openingFps
    confirmedRecovery.begin(generation)
    if (recoveryBlockedReason != null) confirmedRecovery.block(generation)
    confirmedRecovery.observe(generation, CameraRecoverySignal.DEVICE_STARTED)
    var firstStreamingAt: Long? = null
    var streamStartReturnedAt: Long? = null
    var probeStreamProgressed = false
    stateJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
      current.state.collect { state ->
        if (session !== current) return@collect
        Log.d("AIOS:Meta", "camera_state generation=$generation state=$state")
        // Frame waits count from STREAMING: under HFP the first frame can lag it by ~8.5 s (10-08 18:42).
        if (state == StreamState.STREAMING) {
          val streamingAt = SystemClock.elapsedRealtime()
          if (firstStreamingAt == null) firstStreamingAt = streamingAt
          if (firstPacketProbe == null) frames.streaming(streamingAt)
          else firstPacketProbe.timing.streaming(streamingAt)
        }
        if (firstPacketProbe != null) {
          if (state in WARM_STREAM_STATES) probeStreamProgressed = true
          if (probeStreamProgressed && (state == StreamState.STOPPED || state == StreamState.CLOSED)) {
            firstPacketProbe.confirmedBroken = true
            firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_STREAM_STOPPED"))
          }
          return@collect
        }
        val signal = when (state) {
          StreamState.STARTING -> CameraRecoverySignal.STREAM_STARTING
          StreamState.STARTED -> CameraRecoverySignal.STREAM_STARTED
          StreamState.STREAMING -> CameraRecoverySignal.STREAMING
          StreamState.STOPPED -> CameraRecoverySignal.STREAM_STOPPED
          StreamState.CLOSED -> CameraRecoverySignal.STREAM_CLOSED
          else -> null
        }
        signal?.let { confirmedRecovery.observe(generation, it) }?.let {
          frames.fail(it)
          recoverStoppedStream(current, "dat_stream", it)
        }
      }
    }
    errorJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
      current.errorStream.collect { error ->
        if (session !== current) return@collect
        Log.e("AIOS:Meta", "camera_dat_error caller=dat_stream reason=$error sessionState=${device.state.value} streamState=${current.state.value} link=${linkState()} owner=$owner")
        if (firstPacketProbe != null) {
          if (error in setOf(StreamError.CRITICAL_STREAM_ERROR, StreamError.HINGE_CLOSED,
              StreamError.PERMISSIONS_DENIED, StreamError.THERMAL_HOT, StreamError.BATTERY_LOW,
              StreamError.PEAK_POWER_LIMIT)) firstPacketProbe.confirmedBroken = true
          firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_STREAM_ERROR"))
          return@collect
        }
        when (error) {
          StreamError.CRITICAL_STREAM_ERROR -> confirmedRecovery.observe(generation, CameraRecoverySignal.SDK_CRITICAL_ERROR)?.let {
            frames.fail(it)
            recoverStoppedStream(current, "dat_stream_error", it)
          }
          StreamError.HINGE_CLOSED, StreamError.PERMISSIONS_DENIED, StreamError.THERMAL_HOT,
          StreamError.BATTERY_LOW, StreamError.PEAK_POWER_LIMIT -> {
            recoveryBlockedReason = error.name
            confirmedRecovery.block(generation)
          }
          else -> Unit // Temporary lookup/timeouts do not authorize replacing a session.
        }
      }
    }
    deviceStateJob = scope.launch {
      device.state.collect { state ->
        if (deviceSession !== device) return@collect
        Log.d("AIOS:Meta", "camera_device_state generation=$generation state=$state link=${linkState()}")
        if (firstPacketProbe != null) {
          if (state == DeviceSessionState.STOPPED) {
            firstPacketProbe.confirmedBroken = true
            firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_DEVICE_STOPPED"))
          }
          return@collect
        }
        val signal = when (state) {
          DeviceSessionState.STARTED -> CameraRecoverySignal.DEVICE_STARTED
          DeviceSessionState.STOPPED -> CameraRecoverySignal.DEVICE_STOPPED
          else -> null
        }
        signal?.let { confirmedRecovery.observe(generation, it) }?.let {
          frames.fail(it)
          recoverStoppedStream(current, "dat_device", it)
        }
      }
    }
    val collectorScheduledAt = SystemClock.elapsedRealtime()
    videoJob = scope.launch {
      val collectorEnteredAt = SystemClock.elapsedRealtime()
      frameDiagnostic {
        "camera_video_collector generation=$generation openToCollectorMs=${collectorEnteredAt - openStartedAt} scheduledToCollectorMs=${collectorEnteredAt - collectorScheduledAt}"
      }
      var received = 0L
      var rejected = 0L
      var callbacks = 0L
      var staleSessionFrames = 0L
      var nonStreamingFrames = 0L
      var deviceNotStartedFrames = 0L
      var firstCallbackAt: Long? = null
      var firstCopyMs: Long? = null
      try { current.videoStream.collect { frame ->
        val receivedAt = SystemClock.elapsedRealtime()
        if (firstPacketProbe != null) {
          // Both probe modes stop here, before payload copying, raw conversion, frame cache or media.
          // A codec-config callback (often PTS=0) is not a non-config packet or a visible frame.
          if (!firstPacketProbe.timing.measurementFinished && session === current &&
              owner == firstPacketProbe.owner && cameraGeneration == generation) {
            val timing = firstPacketProbe.timing
            if (timing.callback(receivedAt, collectorEnteredAt, frame.buffer.remaining(), frame.width, frame.height,
                frame.isCompressed, frame.isCodecConfig, frame.presentationTimeUs)) {
              MetaStreamAudio.reportFirstPacketProbe(timing.snapshot("running", "waiting", generation = generation))
            }
            if (timing.firstNonConfig != null) {
              if (frame.isCompressed == timing.request.compressed) firstPacketProbe.done.complete(Unit)
              else firstPacketProbe.done.completeExceptionally(IllegalStateException("UNEXPECTED_FRAME_FORMAT"))
            }
          }
          return@collect
        }
        callbacks++
        if (firstCallbackAt == null) {
          firstCallbackAt = receivedAt
          // This is entry into our collector, before copying. SDK production time and
          // time queued upstream of this Main coroutine remain outside this measurement.
          frameDiagnostic {
            "camera_first_video_callback generation=$generation openToCallbackMs=${receivedAt - openStartedAt} collectorToCallbackMs=${receivedAt - collectorEnteredAt} streamingToCallbackMs=${firstStreamingAt?.let { receivedAt - it }} currentSession=${session === current} streamState=${current.state.value} deviceState=${device.state.value}"
          }
        }
        val width = frame.width
        val height = frame.height
        val copyStartedAt = if (received == 0L) SystemClock.elapsedRealtime() else null
        val buffer = frame.buffer.duplicate()
        val bytes = ByteArray(buffer.remaining())
        buffer.get(bytes)
        val copyMs = copyStartedAt?.let { SystemClock.elapsedRealtime() - it }
        if (callbacks == 1L) firstCopyMs = copyMs
        // Keep the original short-circuit filter order; each rejection has one cause.
        if (session !== current) { staleSessionFrames++; return@collect }
        if (current.state.value != StreamState.STREAMING) { nonStreamingFrames++; return@collect }
        if (device.state.value != DeviceSessionState.STARTED) { deviceNotStartedFrames++; return@collect }
        if (!I420FrameConverter.isValid(bytes, width, height)) {
          rejected++
          if (rejected == 1L || rejected % 100 == 0L) {
            Log.w("AIOS:Meta", "camera_frame_rejected generation=$generation count=$rejected width=$width height=$height bytes=${bytes.size}")
          }
          // A transient malformed frame is not a terminal stream failure. Keep
          // collecting; the bounded fresh-frame wait handles persistent damage.
          return@collect
        }
        received++
        confirmedRecovery.validFrame(generation)
        recoveryBlockedReason = null
        frames.resumed()
        if (received == 1L) {
          val validAt = SystemClock.elapsedRealtime()
          val recoveryMs = recoveryStartedAt?.let { receivedAt - it }
          frameDiagnostic {
            "camera_first_frame generation=$generation width=$width height=$height recoveryMs=$recoveryMs link=${linkState()} openToSessionMs=${sessionCreatedAt - openStartedAt} deviceStartMs=${deviceStartedAt - sessionCreatedAt} attachCameraMs=${cameraAttachedAt - deviceStartedAt} openToStartReturnedMs=${streamStartReturnedAt?.let { it - openStartedAt }} openToStreamingMs=${firstStreamingAt?.let { it - openStartedAt }} openToValidMs=${validAt - openStartedAt} streamingToValidMs=${firstStreamingAt?.let { validAt - it }} firstCallbackToValidMs=${firstCallbackAt?.let { validAt - it }} firstCopyMs=$firstCopyMs validCopyMs=$copyMs callbacks=$callbacks staleSessionFrames=$staleSessionFrames nonStreamingFrames=$nonStreamingFrames deviceNotStartedFrames=$deviceNotStartedFrames invalidI420Frames=$rejected"
          }
          recoveryStartedAt = null
        }
        // Retain one owned raw frame; do not encode every preview frame on the collection path.
        frames.offer(SnapshotFrame(bytes, width, height), receivedAt)
        // Wake the shared input scheduler; never encode or send pixels on this callback.
        runCatching { frameEvents(mapOf("deviceId" to selected, "generation" to generation,
          "sequence" to received, "emittedAtMs" to System.currentTimeMillis())) }
        val continuous = media
        if (continuous != null) {
          continuous.video(bytes, width, height, SystemClock.elapsedRealtimeNanos() / 1000)
          return@collect
        }
      }
        if (firstPacketProbe != null) {
          firstPacketProbe.confirmedBroken = true
          firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_STREAM_ENDED"))
        }
        else if (session === current) {
          frames.fail(CameraFrameUnavailable("CAMERA_STREAM_ENDED"))
        }
      } catch (cancelled: CancellationException) { throw cancelled }
      catch (error: Exception) {
        Log.e("AIOS:Meta", "camera_frames_failed generation=$generation received=$received", error)
        if (firstPacketProbe != null) firstPacketProbe.done.completeExceptionally(IllegalStateException("PROBE_FRAME_RECEIVER_FAILED"))
        else if (session === current) {
          frames.fail(CameraFrameUnavailable("CAMERA_FRAME_RECEIVER_FAILED", error))
        }
      } finally {
        if (firstPacketProbe == null && received == 0L) frameDiagnostic {
          "camera_no_valid_frame generation=$generation collectorLifetimeMs=${SystemClock.elapsedRealtime() - collectorEnteredAt} openToFirstCallbackMs=${firstCallbackAt?.let { it - openStartedAt }} callbacks=$callbacks staleSessionFrames=$staleSessionFrames nonStreamingFrames=$nonStreamingFrames deviceNotStartedFrames=$deviceNotStartedFrames invalidI420Frames=$rejected"
        }
      }
    }
    if (inStreamAudio) audioJob = scope.launch {
      var audioFrames = 0L
      var bytes = 0L
      current.audioStream.collect { frame ->
        if (session !== current) return@collect
        val buffer = frame.buffer.duplicate()
        val pcm = ByteArray(buffer.remaining())
        buffer.get(pcm)
        audioFrames++; bytes += pcm.size
        if (audioFrames == 1L || audioFrames % 500 == 0L) Log.i(MetaStreamAudio.TAG, "stream_audio generation=$generation frames=$audioFrames bytes=$bytes ptsUs=${frame.presentationTimeUs}")
        MetaStreamAudio.sink?.invoke(pcm, frame.presentationTimeUs)
      }
    }
    requireAiosRunning()
    current.start().getOrThrow()
    requireAiosRunning()
    streamStartReturnedAt = SystemClock.elapsedRealtime()
    Log.d("AIOS:Meta", "camera_open caller=$caller reason=$reason generation=$generation inStreamAudio=$inStreamAudio fps=$openingFps link=${linkState()} owner=$owner")
    return current
  }

  /** Optional timing diagnostics must never interrupt delivery of a valid frame. */
  private fun frameDiagnostic(message: () -> String) {
    try { Log.d("AIOS:Meta", message()) }
    catch (_: Exception) { /* Diagnostics are best-effort, including SDK state reads. */ }
  }

  private suspend fun close(caller: String, reason: String) = streamLock.serial { closeLocked(caller, reason) }

  /** Wait/encoding failures cannot tear down a running SDK stream. */
  private suspend fun closeIfConfirmedBroken(expected: Stream?, caller: String, reason: String) =
    streamLock.ifCurrent(expected, {session}) {
      if (frames.confirmedFailure() != null && recoveryJob?.isActive != true) closeLocked(caller, reason)
    }

  private suspend fun closeLocked(caller: String, reason: String) {
    Log.d("AIOS:Meta", "camera_close caller=$caller reason=$reason generation=$cameraGeneration state=${session?.state?.value} link=${linkState()} owner=$owner")
    idleJob?.cancel()
    idleJob = null
    videoJob?.cancelAndJoin()
    videoJob = null
    audioJob?.cancelAndJoin()
    audioJob = null
    stateJob?.cancelAndJoin()
    stateJob = null
    deviceStateJob?.cancelAndJoin(); deviceStateJob = null
    errorJob?.cancelAndJoin(); errorJob = null
    deviceErrorJob?.cancelAndJoin(); deviceErrorJob = null
    frames.clear()
    // Diagnostics only: keep the existing close order and exception semantics. No
    // extra wait, camera hold, audio routing change, or SDK retry is introduced.
    val closingGeneration = cameraGeneration
    suspend fun closePhase(phase: String, action: suspend () -> Unit) {
      val startedAt = SystemClock.elapsedRealtime()
      var outcome = "completed"
      frameDiagnostic { "camera_close_phase phase=$phase edge=begin generation=$closingGeneration caller=$caller reason=$reason hfpActive=${glassesInputActive()}" }
      try { action() }
      catch (error: Throwable) { outcome = error.javaClass.simpleName; throw error }
      finally {
        frameDiagnostic { "camera_close_phase phase=$phase edge=end generation=$closingGeneration outcome=$outcome elapsedMs=${SystemClock.elapsedRealtime() - startedAt} hfpActive=${glassesInputActive()}" }
      }
    }
    withContext(NonCancellable + Dispatchers.IO) {
      session?.let { runCatching { closePhase("stream_close") { it.close() } } }
      camera?.let { runCatching { closePhase("camera_close") { it.close() } } }
      deviceSession?.let { device ->
        unconfirmedStoppedDevice = device
        closePhase("device_stop_confirm") {
          val confirmed = confirmedAiosCameraStop({ device.stop() }, { device.state.first { it == DeviceSessionState.STOPPED } })
          frameDiagnostic { "camera_close_stop_confirmed generation=$closingGeneration confirmed=$confirmed" }
          if (confirmed) unconfirmedStoppedDevice = null
        }
      }
    }
    session = null
    camera = null
    deviceSession = null
    preparationOwner = null
    Log.d("AIOS:Meta", "camera_closed caller=$caller reason=$reason generation=$cameraGeneration link=${linkState()} owner=$owner")
  }

  /**
   * Closes the session after [ms] idle. A one-shot warm session ([holdWhileInputActive]) is checked every
   * second instead: it closes at once when the glasses come off, and while the glasses' HFP microphone is
   * recording it stays open (up to [WARM_HOLD_MAX_MS]) — closing then makes DAT switch BTC→BLE, which
   * times out under HFP and tears down the whole glasses link (10-07 21:13).
   */
  private fun idleAfter(ms: Long, holdWhileInputActive: Boolean = false) {
    idleJob?.cancel()
    idleJob = scope.launch {
      val idleMs = ms.coerceIn(1_000, 60_000)
      if (!holdWhileInputActive) delay(idleMs)
      else {
        val started = SystemClock.elapsedRealtime()
        var held = false
        while (true) {
          delay(WARM_POLL_MS)
          if (frames.confirmedFailure() != null && recoveryJob?.isActive != true) { Log.d("AIOS:Meta", "camera_warm_close reason=stream_broken"); break }
          val input = glassesInputActive()
          val decision = warmIdleDecision(SystemClock.elapsedRealtime() - started, idleMs, input, glassesWorn())
          if (decision == WarmIdle.WAIT) {
            if (input && !held && SystemClock.elapsedRealtime() - started >= idleMs) {
              held = true; Log.d("AIOS:Meta", "camera_warm_held reason=glasses_input_active")
            }
            continue
          }
          Log.d("AIOS:Meta", "camera_warm_close reason=${decision.name.lowercase()}")
          break
        }
      }
      idleJob = null
      lock.withLock { try { close("idle_timer", "lease_expired") } finally { owner = null; continuousLease = false } }
    }
  }

  suspend fun warmup(app: String, ms: Long, requestedFps: Int = SEEING_FPS): Map<String, Any> = withContext(Dispatchers.Main.immediate) {
    requireAiosRunning()
    requireCompatibleDevice()
    check(media == null) { "CAMERA_BUSY" }
    check(owner == null || owner == app) { "CAMERA_BUSY" }
    check(lock.tryLock()) { "CAMERA_BUSY" }
    captureJob = currentCoroutineContext()[Job]
    val preparationAtStart = preparationOwner
    var ownedSession = session
    try {
      owner = app
      continuousLease = true
      idleJob?.cancel()
      require(requestedFps in 1..30) { "INVALID_CAMERA_FPS" }
      val reused = session != null
      // Explicit rate applies only to a naturally new session; do not restart a live DAT/HFP link.
      if (session == null) open("warmup", "continuous_lease", streamFps(requestedFps))
      ownedSession = session
      // The public warm-up promise means a usable frame is ready, not just that a session exists.
      frames.awaitWithOneRestart(true) { restartFrames(it) }
      requireAiosRunning()
      idleAfter(ms)
      Log.i("AIOS:Meta", "camera_rate requested=$requestedFps actual=$cameraFps reused=$reused owner=$app")
      mapOf("requested_fps" to requestedFps, "actual_fps" to cameraFps, "reused" to reused)
    }
    catch (error: Throwable) {
      withContext(NonCancellable) {
        try { closeIfConfirmedBroken(ownedSession, "warmup", "confirmed_failure") }
        finally {
          try {
            if (preparationAtStart != null) streamLock.serial {
              // releaseDeviceSession may have deferred to this queued camera request. If warmup
              // never attached a camera, finish that old parent's release here under the same lock.
              if (session == null && camera == null && preparationOwner == preparationAtStart) {
                closeLocked("warmup", "unclaimed_preparation_failed")
              }
            }
          } finally {
            if (session == null) { owner = null; continuousLease = false }
            else idleAfter(ms)
          }
        }
      }
      throw error
    }
    finally { captureJob = null; lock.unlock() }
  }

  suspend fun capture(app: String, requestId: String, mode: String): Map<String, Any> =
      withContext(Dispatchers.Main.immediate) {
    requireAiosRunning()
    requireCompatibleDevice()
    check(media == null) { "CAMERA_BUSY" }
    require(requestId.matches(Regex("[a-zA-Z0-9-]{1,128}"))) { "INVALID_REQUEST" }
    require(mode == "snapshot" || mode == "photo") { "INVALID_REQUEST" }
    check(owner == null || owner == app) { "CAMERA_BUSY" }
    check(lock.tryLock()) { "CAMERA_BUSY" }
    val generation = epoch
    val started = SystemClock.elapsedRealtime()
    captureJob = currentCoroutineContext()[Job]
    // A capture by an owner that did not warm the camera itself (a look) is one-shot: afterwards the
    // session stays warm for anyone. An owner that warmed it (perception) keeps its existing lease.
    val oneShot = owner != app
    owner = app
    idleJob?.cancel()
    var successful = false
    var ownedSession = session
    try {
      val source: String
      val jpeg: ByteArray
      val width: Int
      val height: Int
      var frameAge = 0L
      var frameCaptureElapsedMs: Long? = null
      if (mode == "snapshot") {
        source = "video_frame"
        if (session == null) open("capture", "snapshot_cold", snapshotProbeOwner = app)
        ownedSession = session
        val frame = frames.awaitWithOneRestart(true) { restartFrames(it) }
        frameAge = SystemClock.elapsedRealtime() - frame.receivedAtMs
        frameCaptureElapsedMs = frame.receivedAtMs - started
        width = frame.value.width
        height = frame.value.height
        jpeg = withContext(Dispatchers.Default) {
          val nv21 = checkNotNull(I420FrameConverter.toNv21(frame.value.bytes, width, height)) { "CAMERA_INVALID_FRAME" }
          ByteArrayOutputStream().use { out ->
            check(YuvImage(nv21, ImageFormat.NV21, width, height, null)
                .compressToJpeg(Rect(0, 0, width, height), STREAM_FRAME_JPEG_QUALITY, out)) { "ENCODE_FAILED" }
            out.toByteArray()
          }
        }
      } else {
        source = "native_photo"
        val controller = OneShotPhotoCapture<PhotoData>(open = {
          val current = checkNotNull(session)
          object : OneShotPhotoCapture.Session<PhotoData> {
            override suspend fun awaitReady() { current.awaitCameraReady() }
            override suspend fun capture() = current.capturePhoto().getOrThrow()
            override suspend fun close() { this@MetaCamera.close("capture_photo", "finished") }
          }
        })
        if (session == null) open("capture", "photo_cold")
        ownedSession = session
        val photo = controller.capture()
        val bitmap = withContext(Dispatchers.Default) { decode(photo) }
        width = bitmap.width
        height = bitmap.height
        jpeg = withContext(Dispatchers.Default) {
          ByteArrayOutputStream().use { out ->
            check(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, out)) { "ENCODE_FAILED" }
            out.toByteArray()
          }
        }
      }
      currentCoroutineContext().ensureActive()
      requireAiosRunning()
      check(generation == epoch) { "CANCELLED" }
      val folder = File(context.filesDir, "aios-meta-capture")
      check(folder.isDirectory || folder.mkdirs()) { "STORAGE_ERROR" }
      val file = File(folder, "$requestId.jpg")
      check(!file.exists()) { "DUPLICATE_REQUEST" }
      val atomic = AtomicFile(file)
      val output = atomic.startWrite()
      try { output.write(jpeg); atomic.finishWrite(output) }
      catch (error: Throwable) { atomic.failWrite(output); throw error }
      successful = true
      val elapsed = SystemClock.elapsedRealtime() - started
      Log.d("AIOS:Meta", "capture_complete id=$requestId source=$source bytes=${jpeg.size} elapsedMs=$elapsed frameAgeMs=$frameAge")
      mapOf("id" to requestId, "uri" to file.toURI().toString(), "bytes" to jpeg.size,
          "width" to width, "height" to height, "mime_type" to "image/jpeg",
          "source" to source, "elapsed_ms" to elapsed, "frame_age_ms" to frameAge,
          "device_id" to checkNotNull(selected), "sdk_version" to "1.0.0").let { result ->
        frameCaptureElapsedMs?.let { result + mapOf("frame_capture_elapsed_ms" to it) } ?: result
      }
    } finally {
      captureJob = null
      try {
        if (oneShot) withContext(NonCancellable) { keepWarmOrClose(requestId, successful) }
        else if (!successful) withContext(NonCancellable) {
          try { closeIfConfirmedBroken(ownedSession, "capture", "confirmed_failure") }
          finally {
            if (session == null) { owner = null; continuousLease = false }
            else idleAfter(30_000)
          }
        }
        else if (session != null) idleAfter(30_000) else owner = null
      } finally { lock.unlock() }
    }
  }

  /**
   * After a one-shot capture — success, failure or cancel — the DAT session stays open for the next look
   * (~1-2 s instead of a ~6 s cold start) unless the stream is broken. Closing right after every failed
   * or cancelled look made DAT drop BTC→BLE while HFP was up and tore down the glasses link (10-07 21:13).
   */
  private suspend fun keepWarmOrClose(requestId: String, successful: Boolean) {
    owner = null
    val state = session?.state?.value
    if (state == null || (frames.confirmedFailure() != null && recoveryJob?.isActive != true)) {
      Log.d("AIOS:Meta", "camera_warm_skipped id=$requestId state=$state failed=${frames.failed()}")
      close("capture_warm", "stream_unusable")
      return
    }
    idleAfter(WARM_IDLE_MS, holdWhileInputActive = true)
    Log.d("AIOS:Meta", "camera_kept_warm id=$requestId successful=$successful state=$state")
  }

  /** The glasses' HFP microphone is recording: D21 capture (SelectedBluetoothAudio) holds a SCO communication route. */
  private fun glassesInputActive(): Boolean = runCatching {
    val audio = context.getSystemService(AudioManager::class.java) ?: return@runCatching false
    audio.mode == AudioManager.MODE_IN_COMMUNICATION && if (Build.VERSION.SDK_INT >= 31) {
      audio.communicationDevice?.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    } else @Suppress("DEPRECATION") audio.isBluetoothScoOn
  }.getOrDefault(false)

  /** The selected glasses are connected and not taken off (DAT don/hinge state; unknown counts as worn). */
  private fun glassesWorn(): Boolean {
    val id = selected ?: return false
    val key = Wearables.devices.value.firstOrNull { it.identifier == id } ?: return false
    val metadata = Wearables.devicesMetadata[key]?.value ?: return false
    return metadata.linkState == LinkState.CONNECTED && metadata.donState != DonState.DOFFED &&
        metadata.hingeState?.name != "CLOSED"
  }

  private fun linkState(): String = selected?.let { id ->
    Wearables.devices.value.firstOrNull { it.identifier == id }?.let { Wearables.devicesMetadata[it]?.value?.linkState?.name }
  } ?: "unknown"

  private fun recoveryIntentActive(): Boolean = continuousLease || captureJob?.isActive == true || media != null

  private fun recoveryDeviceAvailable(id: String?): Boolean {
    if (id == null || selected != id || recoveryBlockedReason != null || !MetaCameraPermission.state.granted) return false
    val key = Wearables.devices.value.firstOrNull { it.identifier == id } ?: return false
    val metadata = Wearables.devicesMetadata[key]?.value ?: return false
    return metadata.linkState == LinkState.CONNECTED && metadata.hingeState?.name != "CLOSED"
  }

  /** Only current SDK terminal evidence can spend the incident's single recovery budget. */
  private fun recoverStoppedStream(current: Stream, caller: String, failure: ConfirmedCameraFailure) {
    if (AiosMetaPause.isPaused(context) || session !== current || recoveryJob?.isActive == true ||
        !recoveryIntentActive()) return
    val expectedEpoch = epoch
    val expectedDevice = selected
    val fps = cameraFps
    val reason = failure.message ?: "CAMERA_TERMINATED"
    var didReplace = false
    val job = scope.launch(start = CoroutineStart.LAZY) {
      try {
        // DAT state and error are separate flows. Let their already pending callbacks converge
        // before spending the budget; a permissions/hinge/resource stop must not race a restart.
        delay(CAMERA_TERMINAL_CONFIRM_MS)
        val replaced = streamLock.serial {
          if (session !== current || epoch != expectedEpoch || !recoveryIntentActive() ||
              !recoveryDeviceAvailable(expectedDevice)) {
            Log.d("AIOS:Meta", "camera_recovery_skipped caller=$caller proof=${failure.proof} blocked=$recoveryBlockedReason generation=${failure.generation} link=${linkState()}")
            return@serial false
          }
          if (failure.proof != CameraRecoveryProof.SDK_CRITICAL_ERROR &&
              current.state.value in WARM_STREAM_STATES && deviceSession?.state?.value == DeviceSessionState.STARTED) {
            frames.resumed()
            Log.d("AIOS:Meta", "camera_recovery_skipped caller=$caller reason=sdk_resumed generation=$cameraGeneration")
            return@serial false
          }
          requireCompatibleDevice()
          if (!confirmedRecovery.claim(cameraGeneration, failure)) {
            Log.d("AIOS:Meta", "camera_recovery_skipped caller=$caller reason=proof_obsolete_or_budget_used generation=$cameraGeneration")
            return@serial false
          }
          recoveryStartedAt = SystemClock.elapsedRealtime()
          Log.w("AIOS:Meta", "camera_recovery_requested caller=$caller proof=${failure.proof} reason=$reason generation=$cameraGeneration link=${linkState()}")
          val retiredDevice = deviceSession
          closeLocked(caller, reason)
          // Local STOPPED can precede the old transport's EOF. Immediate recreation lost the new
          // parent in the probe; leave its observed 1 s settle gap without claiming a remote ACK.
          delay(CAMERA_RECOVERY_SETTLE_MS)
          currentCoroutineContext().ensureActive()
          if (epoch != expectedEpoch || !recoveryIntentActive() || !recoveryDeviceAvailable(expectedDevice)) return@serial false
          check(retiredDevice?.state?.value == DeviceSessionState.STOPPED) { "CAMERA_RECOVERY_STOP_INCOMPLETE" }
          try { openLocked(caller, reason, fps, reuseGrantedPermission = true) }
          catch (error: Throwable) { withContext(NonCancellable) { closeLocked(caller, "recovery_open_failed") }; throw error }
          true
        }
        if (replaced) {
          didReplace = true
          // Keep the shared job alive until a real frame or bounded failure. Reaching STREAMING
          // does not rearm the budget, and event/capture waiters join this one job.
          if (withTimeoutOrNull(20_000) { frames.awaitFresh(reuseDelivered = true) } == null) {
            Log.w("AIOS:Meta", "camera_recovery_no_frame generation=$cameraGeneration reason=wait_expired_no_restart")
          }
        }
      } catch (cancelled: CancellationException) { throw cancelled }
      catch (error: Exception) {
        Log.e("AIOS:Meta", "camera_recovery_failed caller=$caller reason=$reason link=${linkState()}", error)
        if (epoch == expectedEpoch && frames.confirmedFailure() == null) frames.fail(CameraFrameUnavailable("CAMERA_RECOVERY_FAILED", error))
      }
    }
    recoveryJob = job
    job.invokeOnCompletion {
      // A new terminal event can race completion after the recovered stream has really delivered a
      // frame. Hand it off once; an unsuccessful replacement remains ineligible and cannot loop.
      val pending = frames.confirmedFailure()
      val active = session
      if (didReplace && epoch == expectedEpoch && recoveryJob === job && pending != null &&
          pending.generation != failure.generation && active != null &&
          confirmedRecovery.eligible(cameraGeneration, pending)) recoverStoppedStream(active, "dat_after_frame", pending)
    }
    job.start()
  }

  private suspend fun restartFrames(reason: String) {
    recoveryJob?.takeIf { it.isActive }?.let { it.join(); return }
    val failure = frames.confirmedFailure() ?: return
    val current = session ?: return
    recoverStoppedStream(current, "capture_wait:$reason", failure)
    recoveryJob?.join()
  }

  suspend fun stop(app: String?, caller: String = "cancel", reason: String = "owner_released") = withContext(Dispatchers.Main.immediate) {
    if (app != null && owner != app) {
      releaseDeviceSession(app)
      return@withContext
    }
    epoch++
    confirmedRecovery.cancel()
    continuousLease = false
    recoveryJob?.cancelAndJoin(); recoveryJob = null
    preparationJob?.cancelAndJoin(); preparationJob = null
    firstPacketProbeJob?.cancel()
    captureJob?.cancel()
    lock.withLock {
      // A cancelled one-shot capture has already handed its (healthy) session over as warm: keep it.
      if (app != null && media == null && owner != app) return@withLock
      try { media?.stop(true) } finally { media = null; MetaMediaService.finish(context); try { close(caller, reason) } finally { owner = null } }
    }
  }

  suspend fun startMedia(app: String, id: String, values: Map<String, Any?>): Map<String, Any?> = withContext(Dispatchers.Main.immediate) {
    requireAiosRunning()
    requireCompatibleDevice()
    require(id.matches(Regex("[a-zA-Z0-9-]{1,128}"))) { "INVALID_MEDIA_ID" }
    val options = MediaOptions.parse(values)
    check(media == null && owner == null && lock.tryLock()) { "CAMERA_BUSY" }
    captureJob = currentCoroutineContext()[Job]
    try {
      val active = MetaMediaSession(context, app, id, options, checkNotNull(selected) { "NOT_CONNECTED" }) { mediaEvents(it) }
      media = active; owner = app
      MetaMediaService.begin(context, options.audio) { scope.launch { stop(null) } }
      val started = scope.async { active.start() }
      try {
        open("media", "start", streamFps(options.fps))
        // Slow source frames are not evidence of a broken DAT session. Terminal callbacks alone
        // authorize recovery; the media session retains its existing startup deadline.
        started.await()
        requireAiosRunning()
      }
      catch (e: Throwable) { started.cancel(); withContext(NonCancellable) { runCatching { active.stop(true) }; close("media", "start_failed") }; throw e }
      val released = scope.async {
        val result = runCatching { active.done.await() }
        lock.withLock {
          if (media === active) {
            try { close("media", "completed") } finally { media = null; owner = null; MetaMediaService.finish(context) }
          }
        }
        result.getOrThrow()
      }
      completedMedia[id] = app to released
      while (completedMedia.size > 32) completedMedia.remove(completedMedia.keys.first())
      active.snapshot()
    } catch (e: Throwable) { media = null; owner = null; MetaMediaService.finish(context); throw e }
    finally { captureJob = null; lock.unlock() }
  }
  suspend fun waitMedia(app: String, id: String): Map<String, Any?> {
    val entry = withContext(Dispatchers.Main.immediate) {
      completedMedia[id]?.takeIf { it.first == app } ?: error("MEDIA_NOT_OWNED")
    }
    return entry.second.await()
  }
  suspend fun stopMedia(app: String, id: String, cancel: Boolean): Map<String, Any?> = withContext(Dispatchers.Main.immediate) {
    val active = media
    if (active == null) return@withContext waitMedia(app, id)
    check(active.owner == app && active.id == id) { "MEDIA_NOT_OWNED" }
    try { active.stop(cancel) } finally {
      lock.withLock {
        if (media === active) { media = null; try { close("media", "stop_requested") } finally { owner = null; MetaMediaService.finish(context) } }
      }
    }
  }
  fun mediaAudio(app: String, id: String, bytes: ByteArray) {
    if (AiosMetaPause.isPaused(context)) return
    media?.takeIf { it.owner == app && it.id == id }?.pcm(bytes, SystemClock.elapsedRealtimeNanos() / 1000)
  }
  fun mediaKeepalive(app: String, id: String) { media?.takeIf { it.owner == app && it.id == id }?.keepalive() }
  fun mediaSnapshot(): Map<String, Any?> = media?.snapshot() ?: mapOf("state" to "idle")
  suspend fun background() {
    if (media != null) return
    if (keepAuthorizedCameraOnBackground(continuousLease, owner, MetaCameraPermission.state.granted)) {
      Log.d("AIOS:Meta", "camera_background_keep caller=activity_background reason=authorized_activity owner=$owner state=${session?.state?.value} link=${linkState()}")
      return
    }
    stop(null, "activity_background", "no_authorized_camera_activity")
  }

  fun shutdown() {
    MetaStreamAudio.detachFirstPacketProbe(this)
    scope.launch { try { stop(null, "shutdown", "module_destroyed") } finally { scope.cancel() } }
  }

  private fun decode(photo: PhotoData): Bitmap = when (photo) {
    is PhotoData.Bitmap -> photo.bitmap
    is PhotoData.HEIC -> {
      val buffer = photo.data.duplicate()
      val bytes = ByteArray(buffer.remaining()); buffer.get(bytes)
      val bitmap = checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size)) { "DECODE_FAILED" }
      val exif = ExifInterface(ByteArrayInputStream(bytes))
      val matrix = Matrix()
      when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
        ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.setScale(1f, -1f)
        ExifInterface.ORIENTATION_TRANSPOSE -> { matrix.setRotate(90f); matrix.postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
        ExifInterface.ORIENTATION_TRANSVERSE -> { matrix.setRotate(-90f); matrix.postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
      }
      if (matrix.isIdentity) bitmap else Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }
  }
}

/** How long a one-shot (look) session stays warm after its capture when nothing holds it longer. */
internal const val WARM_IDLE_MS = 30_000L
/** A warm session held open because the glasses' HFP microphone is recording closes after this at most. */
internal const val WARM_HOLD_MAX_MS = 180_000L
internal const val WARM_POLL_MS = 1_000L
/** Observed successful full-parent recovery gap; not a frame timeout or remote ACK. */
internal const val CAMERA_RECOVERY_SETTLE_MS = 1_000L
/** Converge terminal state/error callbacks and recheck their cause before replacing anything. */
internal const val CAMERA_TERMINAL_CONFIRM_MS = 250L
/** Stream states a warm session may be kept in; anything else (stopping, stopped, closed, paused) closes it. */
internal val WARM_STREAM_STATES = setOf(StreamState.STARTING, StreamState.STARTED, StreamState.STREAMING)

internal enum class WarmIdle { WAIT, IDLE, NOT_WORN, HOLD_LIMIT }

/** What the warm session's idle timer does now, [elapsedMs] after the capture ended. */
internal fun warmIdleDecision(elapsedMs: Long, idleMs: Long, inputActive: Boolean, worn: Boolean,
                              holdMaxMs: Long = WARM_HOLD_MAX_MS): WarmIdle = when {
  !worn -> WarmIdle.NOT_WORN
  elapsedMs < idleMs -> WarmIdle.WAIT
  elapsedMs >= holdMaxMs -> WarmIdle.HOLD_LIMIT
  inputActive -> WarmIdle.WAIT
  else -> WarmIdle.IDLE
}

/** DAT's lowest stream rate, used whenever the camera only has to see. */
internal const val SEEING_FPS = 2
/** Requested only for a new one-shot snapshot stream; existing perception streams keep their rate. */
internal const val COLD_SNAPSHOT_FPS = 24
/** JPEG quality for frames taken from the stream for the model to look at; smaller uploads, same reading. Saved photos keep 95. */
internal const val STREAM_FRAME_JPEG_QUALITY = 75
/** The DAT stream rate for a recording / live stream of [fps]: the lowest valid rate at or above it. */
internal fun streamFps(fps: Int): Int = listOf(2, 7, 15, 24, 30).firstOrNull { it >= fps } ?: 30

/** Backgrounding does not revoke the existing Activity camera lease. */
internal fun keepAuthorizedCameraOnBackground(continuousLease: Boolean, owner: String?, permissionGranted: Boolean): Boolean =
    continuousLease && owner != null && permissionGranted
