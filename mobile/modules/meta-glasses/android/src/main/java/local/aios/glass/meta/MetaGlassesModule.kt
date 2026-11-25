package local.aios.glass.meta

import android.content.BroadcastReceiver
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.types.Permission
import com.meta.wearable.dat.core.types.PermissionStatus
import com.meta.wearable.dat.core.types.RegistrationState
import com.meta.wearable.dat.core.types.WearablesError
import com.meta.wearable.dat.core.types.LinkState
import com.meta.wearable.dat.core.types.ChargingState
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal object MetaPermissionRequest {
  val lock = Mutex()
  var pending: CompletableDeferred<Boolean>? = null
}

class MetaPermissionActivity : ComponentActivity() {
  private val launcher = registerForActivityResult(Wearables.RequestPermissionContract()) {
    MetaPermissionRequest.pending?.complete(it.getOrNull() == PermissionStatus.Granted)
    finish()
  }
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (MetaPermissionRequest.pending == null) { finish(); return }
    if (savedInstanceState == null) launcher.launch(Permission.CAMERA)
  }
  override fun onDestroy() {
    if (isFinishing) MetaPermissionRequest.pending?.complete(false)
    super.onDestroy()
  }
}

/** SDK registration redirect only; it cannot invoke camera commands. */
class MetaRedirectActivity : ComponentActivity() {
  private var updating = false
  override fun startActivityForResult(intent: Intent, requestCode: Int, options: Bundle?) {
    if (updating || intent.data?.scheme == "fb-viewapp") Log.i("AIOS:Meta", "redirect_start ${intent.dataString}")
    super.startActivityForResult(intent, requestCode, options)
  }
  override fun onStop() {
    super.onStop()
    if (updating) finish()
  }
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    Wearables.initialize(applicationContext).onFailure { error, _ ->
      if (error != WearablesError.ALREADY_INITIALIZED)
        Log.e("AIOS:Meta", "registration_redirect_initialize_failed: ${error.description}")
    }
    // Debuggable builds: `adb shell am start -d aiosglassmeta://update-dat-app` opens Meta AI's
    // update page for the DAT app on the glasses (START_ERROR_DAT_APP_ON_THE_GLASSES_UPDATE_REQUIRED).
    if (intent?.data?.host == "update-dat-app" &&
        (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
      val result = Wearables.openDATGlassesAppUpdate(this)
      Log.i("AIOS:Meta", "open_dat_app_update error=${result.errorOrNull()}")
      // Stay until Meta AI is in front: its handler starts the update page as a second hop,
      // which the system refuses as a background start once this activity has finished.
      updating = true; return
    }
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      it.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      startActivity(it)
    }
    finish()
  }
}

class MetaGlassesModule : Module() {
  private var camera: MetaCamera? = null
  private var initialized = false
  private var selectionRevision = 0L
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var monitor: Job? = null
  private var links: MetaLinkKeeper? = null
  private val discovery = MetaDiscoveryRecovery(
    { context().getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true },
    { MetaLinkedDevice.find(it) != null },
    { Wearables.devices.value.isNotEmpty() },
    {
      MetaLinkedDevice.rediscover(context())
      subscribe()
      Log.i("AIOS:Meta", "discovery_restart reason=missing_saved_device")
    },
  )
  private var pauseReceiverContext: Context? = null
  private val bluetoothReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action == BluetoothAdapter.ACTION_STATE_CHANGED) {
        discovery.reset()
        if (intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR) == BluetoothAdapter.STATE_ON &&
            !AiosMetaPause.isPaused(context) && camera?.selected != null) {
          scope.launch {
            try { links?.reattach() }
            catch (error: Exception) { Log.e("AIOS:Meta", "bluetooth_discovery_recovery_failed", error) }
          }
        }
      }
    }
  }
  private val pauseReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action != AiosMetaPause.ACTION || !AiosMetaPause.isPaused(context)) return
      scope.launch {
        try { camera?.suspendForAiosPause() }
        catch (error: Exception) { Log.e("AIOS:Meta", "aios_pause_camera_stop_unconfirmed", error) }
      }
    }
  }
  private fun context(): Context = checkNotNull(appContext.reactContext)
  private fun initialize() {
    if (initialized) return
    val nativeContext = context()
    check(android.app.Application.getProcessName() == nativeContext.applicationInfo.processName) { "META_REQUIRES_MAIN_PROCESS" }
    val cleared = MetaTransientCaptureFiles.prepare(nativeContext.filesDir)
    if (cleared > 0) Log.i("AIOS:Meta", "transient_frame_startup_cleanup files=$cleared")
    Wearables.initialize(context()).let { result ->
      if (result.errorOrNull() != WearablesError.ALREADY_INITIALIZED) result.getOrThrow()
    }
    runCatching { MetaStreamAudio.registerIfDebuggable(context()) }
    camera = MetaCamera(context())
    val pauseContext = nativeContext.applicationContext
    ContextCompat.registerReceiver(pauseContext, pauseReceiver, IntentFilter(AiosMetaPause.ACTION), ContextCompat.RECEIVER_NOT_EXPORTED)
    ContextCompat.registerReceiver(pauseContext, bluetoothReceiver, IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED), ContextCompat.RECEIVER_EXPORTED)
    pauseReceiverContext = pauseContext
    camera!!.frameEvents = { sendEvent("frameAvailable", it) }
    camera!!.mediaEvents = { sendEvent("media", it) }
    links = MetaLinkKeeper(scope, ::linked, { id ->
      if (!AiosMetaPause.isPaused(context()) && camera?.selected == id &&
          Wearables.registrationState.value == RegistrationState.REGISTERED) discovery.recover(id)
      MetaLinkedDevice.find(id)?.createLinkLease(LINK_LEVEL_LOW, LINK_ATTRIBUTION) { state ->
        Log.i("AIOS:Meta", "link_lease_state id=$id state=$state")
      }?.let { lease -> LinkLease { lease.dispose() } }
    }, { Log.i("AIOS:Meta", it) })
    initialized = true
    subscribe()
  }

  /** (Re)subscribes to DAT's device, metadata and registration flows; a re-attach starts them afresh. */
  private fun subscribe() {
    monitor?.cancel()
    monitor = scope.launch {
      launch { Wearables.devices.collectLatest { devices ->
        changed()
        coroutineScope { devices.forEach { id -> launch {
          Wearables.devicesMetadata[id]?.collect { changed() }
        } } }
      } }
      launch { Wearables.registrationState.collect { changed() } }
    }
  }

  private fun changed() {
    links?.check()
    camera?.checkPreparedDevice()
    sendEvent("change", emptyMap<String, Any>())
  }

  private fun linked(id: String): Boolean {
    val key = Wearables.devices.value.firstOrNull { it.identifier == id } ?: return false
    return Wearables.devicesMetadata[key]?.value?.linkState == LinkState.CONNECTED
  }

  override fun definition() = ModuleDefinition {
    Name("AIOSMetaGlasses")
    Events("change", "media", "frameAvailable")
    AsyncFunction("start") Coroutine { -> withContext(Dispatchers.Main.immediate) { initialize() } }
    AsyncFunction("restartHost") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      val activity = checkNotNull(appContext.currentActivity) { "HOST_NOT_FOREGROUND" }
      check(!activity.isFinishing && !activity.isDestroyed) { "HOST_NOT_FOREGROUND" }
      activity.startActivity(Intent(activity, HostRestartActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    } }
    AsyncFunction("register") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      initialize(); Wearables.startRegistration(checkNotNull(appContext.currentActivity) { "HOST_NOT_FOREGROUND" })
    } }
    AsyncFunction("snapshot") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      initialize()
      mapOf("registered" to (Wearables.registrationState.value == RegistrationState.REGISTERED),
          "sdkVersion" to "1.0.0", "selected" to camera?.selected,
          "cameraPermission" to MetaCameraPermission.state.granted,
          "devices" to Wearables.devices.value.map { id ->
            val metadata = Wearables.devicesMetadata[id]?.value
            mapOf("id" to id.identifier, "name" to (metadata?.name ?: "Ray-Ban Meta"),
                "available" to (metadata?.linkState == LinkState.CONNECTED),
                "battery" to metadata?.takeIf { it.linkState == LinkState.CONNECTED }?.batteryLevel?.takeIf { it in 0..100 },
                "charging" to when (metadata?.takeIf { it.linkState == LinkState.CONNECTED }?.chargingState) {
                  ChargingState.CHARGING -> true
                  ChargingState.NOT_CHARGING -> false
                  else -> null
                },
                // Wear signal for the glasses' call audio (Meta refuses it off the head); "unknown" when not reported.
                "donState" to (metadata?.takeIf { it.linkState == LinkState.CONNECTED }?.donState?.name?.lowercase() ?: "unknown"),
                "hingeState" to (metadata?.takeIf { it.linkState == LinkState.CONNECTED }?.hingeState?.name?.lowercase() ?: "unknown"),
                "firmware" to (metadata?.firmwareInfo ?: ""),
                "compatibility" to (metadata?.compatibility?.toString() ?: "unknown"))
          })
    } }
    AsyncFunction("checkCameraPermission") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      initialize(); MetaCameraPermission.state.check().also { camera?.checkPreparedDevice() }
    } }
    AsyncFunction("requestCameraPermission") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      initialize()
      MetaCameraPermission.state.request { MetaPermissionRequest.lock.withLock {
        val pending = CompletableDeferred<Boolean>()
        MetaPermissionRequest.pending = pending
        try {
          checkNotNull(appContext.currentActivity) { "HOST_NOT_FOREGROUND" }
              .startActivity(Intent(context(), MetaPermissionActivity::class.java))
          withTimeout(120_000) { pending.await() }
        } finally { MetaPermissionRequest.pending = null }
      } }
    } }
    AsyncFunction("select") Coroutine { id: String? ->
      withContext(Dispatchers.Main.immediate) {
        if (id != null) check(!AiosMetaPause.isPaused(context())) { "AIOS_PAUSED" }
        val revision = ++selectionRevision
        initialize()
        val applied = camera!!.select(id)
        if (id == null && (!applied || revision != selectionRevision)) return@withContext
        check(applied && revision == selectionRevision && camera?.selected == id) { "CANCELLED" }
        if (id != null) check(!AiosMetaPause.isPaused(context())) { "AIOS_PAUSED" }
        discovery.reset()
        links?.select(id)
      }
    }
    // 「重新检查」: re-subscribe DAT's flows, lease the selected glasses' link again, and wait briefly for it.
    AsyncFunction("reattach") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      check(!AiosMetaPause.isPaused(context())) { "AIOS_PAUSED" }
      initialize()
      subscribe()
      discovery.reset()
      val id = camera?.selected
      val leased = links?.reattach() ?: false
      val ok = id != null && Wearables.registrationState.value == RegistrationState.REGISTERED &&
          (linked(id) || withTimeoutOrNull(REATTACH_WAIT_MS) { while (!linked(id)) delay(250); true } == true)
      check(!AiosMetaPause.isPaused(context()) && camera?.selected == id) { "CANCELLED" }
      val devices = Wearables.devices.value.joinToString { "${it.identifier}:${Wearables.devicesMetadata[it]?.value?.linkState}" }
      Log.i("AIOS:Meta", "reattach id=$id registration=${Wearables.registrationState.value} leased=$leased linked=$ok devices=[$devices]")
      sendEvent("change", emptyMap<String, Any>())
      ok
    } }
    AsyncFunction("capture") Coroutine { owner: String, id: String, mode: String ->
      withContext(Dispatchers.Main.immediate) { initialize(); camera!!.capture(owner, id, mode) }
    }
    AsyncFunction("warmup") Coroutine { owner: String, durationMs: Double ->
      withContext(Dispatchers.Main.immediate) { initialize(); camera!!.warmup(owner, durationMs.toLong()); Unit }
    }
    AsyncFunction("warmupWithFps") Coroutine { owner: String, durationMs: Double, requestedFps: Double ->
      require(requestedFps.isFinite() && requestedFps >= 1 && requestedFps <= 30) { "INVALID_CAMERA_FPS" }
      withContext(Dispatchers.Main.immediate) { initialize(); camera!!.warmup(owner, durationMs.toLong(), kotlin.math.ceil(requestedFps).toInt()) }
    }
    AsyncFunction("prepareDeviceSession") Coroutine { owner: String ->
      withContext(Dispatchers.Main.immediate) { initialize(); camera!!.prepareDeviceSession(owner) }
    }
    AsyncFunction("releaseDeviceSession") Coroutine { owner: String -> camera?.releaseDeviceSession(owner) }
    AsyncFunction("cancel") Coroutine { owner: String? -> camera?.stop(owner) }
    AsyncFunction("suspendForAiosPause") Coroutine { -> withContext(Dispatchers.Main.immediate) {
      camera?.suspendForAiosPause()
      Unit
    } }
    AsyncFunction("mediaStart") Coroutine { owner: String, id: String, options: Map<String, Any?> ->
      withContext(Dispatchers.Main.immediate) { initialize(); camera!!.startMedia(owner, id, options) }
    }
    AsyncFunction("mediaWait") Coroutine { owner: String, id: String -> camera!!.waitMedia(owner, id) }
    AsyncFunction("mediaStop") Coroutine { owner: String, id: String, cancel: Boolean -> camera!!.stopMedia(owner, id, cancel) }
    Function("mediaKeepalive") { owner: String, id: String -> camera?.mediaKeepalive(owner, id) }
    Function("mediaAudio") { owner: String, id: String, base64: String ->
      require(base64.length <= 12000) { "PCM_TOO_LARGE" }
      camera?.mediaAudio(owner, id, android.util.Base64.decode(base64, android.util.Base64.DEFAULT))
    }
    Function("mediaSnapshot") { camera?.mediaSnapshot() ?: mapOf("state" to "idle") }
    AsyncFunction("mediaReadIndex") Coroutine { -> withContext(Dispatchers.IO) {
      AtomicMediaIndex(context()).read()
    } }
    AsyncFunction("mediaWriteIndex") Coroutine { json: String -> withContext(Dispatchers.IO) {
      AtomicMediaIndex(context()).write(json)
    } }
    OnActivityEntersBackground { scope.launch { camera?.background() } }
    OnDestroy {
      pauseReceiverContext?.let {
        runCatching { it.unregisterReceiver(pauseReceiver) }
        runCatching { it.unregisterReceiver(bluetoothReceiver) }
      }; pauseReceiverContext = null
      monitor?.cancel(); links?.close(); camera?.shutdown(); scope.cancel()
    }
  }
}

/** DAT's own persistent device lease: LOW link level, attribution 1 (DeviceManager.persistentLow). */
private const val LINK_LEVEL_LOW = 0
private const val LINK_ATTRIBUTION = 1
/** How long 「重新检查」 waits for the leased link before reporting it still down. */
private const val REATTACH_WAIT_MS = 8_000L
