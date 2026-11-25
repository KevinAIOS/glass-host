package local.aios.glass.signals

import android.Manifest
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.telecom.TelecomManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Observes device state only: no permission prompts, audio routing, or capture. */
@Suppress("DEPRECATION")
class PhoneSignalsModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private var observing = false
  @Volatile private var destroyed = false
  private var context: Context? = null
  private var receiver: BroadcastReceiver? = null
  private var audio: AudioManager? = null
  private var audioCallback: AudioDeviceCallback? = null
  private var telephony: TelephonyManager? = null
  private var callListener: PhoneStateListener? = null
  private var previous: Map<String, Any>? = null

  private fun read(block: () -> Any): Any = try { block() }
    catch (_: SecurityException) { "permission_denied" }
    catch (_: UnsupportedOperationException) { "not_supported" }
    catch (_: RuntimeException) { "no_data_yet" }

  private fun snapshot(): Map<String, Any> {
    val app = appContext.reactContext ?: return mapOf(
      "screen" to "no_data_yet", "unlocked" to "no_data_yet",
      "inCall" to "no_data_yet", "headphones" to "no_data_yet")
    val power = app.getSystemService(PowerManager::class.java)
    val keyguard = app.getSystemService(KeyguardManager::class.java)
    return mapOf(
      "screen" to read { power?.let { if (it.isInteractive) "on" else "off" } ?: "not_supported" },
      "unlocked" to read {
        if (power == null || keyguard == null) "not_supported"
        else power.isInteractive && !keyguard.isKeyguardLocked
      },
      "inCall" to read {
        // Use only the Host's existing OS grant; never request it here or expose phone numbers.
        if (app.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED)
          "permission_denied"
        else app.getSystemService(TelecomManager::class.java)?.isInCall ?: "not_supported"
      },
      "headphones" to read {
        app.getSystemService(AudioManager::class.java)?.getDevices(AudioManager.GET_DEVICES_OUTPUTS)?.any {
          it.type in setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_BLE_HEADSET)
        } ?: "not_supported"
      })
  }

  private fun publish() {
    if (!observing || destroyed) return
    val state = snapshot()
    if (state != previous) {
      previous = state
      sendEvent("change", state)
    }
  }

  private fun refreshCallListener() {
    val app = context ?: return
    val granted = app.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      stopCallListener()
      return
    }
    if (callListener != null) return
    val manager = app.getSystemService(TelephonyManager::class.java) ?: return
    val listener = object : PhoneStateListener() {
      override fun onCallStateChanged(state: Int, phoneNumber: String?) { publish() }
    }
    try {
      manager.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
      telephony = manager
      callListener = listener
    } catch (_: RuntimeException) { /* snapshot reports denied/unsupported instead of a fabricated call state. */ }
  }

  private fun stopCallListener() {
    callListener?.let { try { telephony?.listen(it, PhoneStateListener.LISTEN_NONE) } catch (_: RuntimeException) {} }
    callListener = null
    telephony = null
  }

  private fun start() {
    if (observing || destroyed) return
    val app = appContext.reactContext?.applicationContext ?: return
    context = app
    observing = true
    previous = null
    val listener = object : BroadcastReceiver() {
      override fun onReceive(context: Context?, intent: Intent?) { publish() }
    }
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_ON)
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_USER_PRESENT)
    }
    try {
      // Intent extras are never trusted; events only trigger a fresh system-service reading.
      if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(listener, filter, Context.RECEIVER_NOT_EXPORTED)
      else app.registerReceiver(listener, filter)
      receiver = listener
    } catch (_: RuntimeException) { /* Foreground snapshots can still report the current state. */ }
    val callback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) { publish() }
      override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) { publish() }
    }
    try {
      audio = app.getSystemService(AudioManager::class.java)
      audio?.registerAudioDeviceCallback(callback, handler)
      audioCallback = callback
    } catch (_: RuntimeException) { /* The snapshot keeps the availability reason. */ }
    refreshCallListener()
    publish()
  }

  private fun stop() {
    observing = false
    receiver?.let { try { context?.unregisterReceiver(it) } catch (_: RuntimeException) {} }
    receiver = null
    audioCallback?.let { try { audio?.unregisterAudioDeviceCallback(it) } catch (_: RuntimeException) {} }
    audioCallback = null
    audio = null
    stopCallListener()
    context = null
    previous = null
  }

  override fun definition() = ModuleDefinition {
    Name("AIOSPhoneSignals")
    Events("change")
    AsyncFunction("snapshot") { snapshot() }
    OnStartObserving { handler.post { start() } }
    OnStopObserving { handler.post { stop() } }
    OnActivityEntersForeground { handler.post { if (observing) { refreshCallListener(); publish() } } }
    OnDestroy { destroyed = true; handler.post { stop() } }
  }
}
