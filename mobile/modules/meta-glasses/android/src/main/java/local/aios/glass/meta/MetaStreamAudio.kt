package local.aios.glass.meta

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.os.Build
import android.util.Log
import com.meta.wearable.dat.camera.types.AudioCodec
import com.meta.wearable.dat.camera.types.AudioSampleRate
import com.meta.wearable.dat.camera.types.StreamConfiguration
import com.meta.wearable.dat.camera.types.VideoQuality
import org.json.JSONObject

/**
 * In-stream audio (DAT 1.0.0 `StreamConfiguration.audioCodec`, `Stream.audioStream`): the
 * glasses' microphone as uncompressed 16 kHz mono PCM inside the camera stream, no HFP, output
 * stays A2DP, no beamforming; Meta ships it on the development/beta channel only. OFF by
 * default: the glasses' microphone stays the HFP route in SelectedBluetoothAudio. When on, the
 * camera stream carries the PCM and [sink] receives it, for a later switch of the capture source.
 *
 * adb, debuggable builds only:
 *   adb shell am broadcast -a local.aios.glass.DEBUG_META_AUDIO -p local.aios.glass --es cmd on|off|status
 *   --es cmd snapshot-fps --ei fps 2|7|15 arms one cold Host snapshot; snapshot-fps-clear cancels it.
 *   --es cmd first-packet --es probeId <id> --es mode encoded|decoded --ei fps 2
 * starts a separate metadata-only cold stream, with results in status and first_packet_probe logs.
 * The snapshot probe is memory-only and never starts, stops, or changes an existing stream.
 * Audio mode takes effect on the next camera stream start. Logged under AIOS:MetaAudio.
 */
internal object MetaStreamAudio {
  const val ACTION = "local.aios.glass.DEBUG_META_AUDIO"
  const val TAG = "AIOS:MetaAudio"
  private const val PREFS = "aios.meta.stream-audio"
  private const val KEY = "in_stream_audio"
  private val snapshotFpsProbe = ColdSnapshotFpsProbe()
  private var firstPacketOwner: Any? = null
  private var firstPacketHandler: ((FirstPacketProbeRequest) -> Map<String, Any?>)? = null
  @Volatile private var lastFirstPacketProbe: Map<String, Any?>? = null
  @Volatile private var registered = false
  /** Receives in-stream PCM (16-bit LE, 16 kHz mono) and its presentation time; null until a capture source uses it. */
  @Volatile var sink: ((ByteArray, Long) -> Unit)? = null

  fun enabled(context: Context): Boolean =
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY, false)

  fun setEnabled(context: Context, on: Boolean) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY, on).apply()
  }

  /** Existing raw-video default; compression is explicit only for the isolated debug probe. */
  fun configuration(inStreamAudio: Boolean, fps: Int = SEEING_FPS,
                    compressVideo: Boolean = false): StreamConfiguration = StreamConfiguration(
    audioCodec = if (inStreamAudio) AudioCodec.PCM(AudioSampleRate.RATE_16000, 1) else null,
    videoQuality = VideoQuality.MEDIUM, frameRate = fps, compressVideo = compressVideo)

  fun attachFirstPacketProbe(context: Context, owner: Any,
                            handler: (FirstPacketProbeRequest) -> Map<String, Any?>) {
    if (!isDebuggable(context)) return
    synchronized(this) { firstPacketOwner = owner; firstPacketHandler = handler }
  }

  fun detachFirstPacketProbe(owner: Any) = synchronized(this) {
    if (firstPacketOwner === owner) { firstPacketOwner = null; firstPacketHandler = null }
  }

  fun reportFirstPacketProbe(result: Map<String, Any?>) {
    lastFirstPacketProbe = result
    try { Log.i(TAG, "first_packet_probe ${JSONObject(result)}") }
    catch (_: Exception) { /* A best-effort diagnostic must not hold the camera lock or interrupt cleanup. */ }
  }

  /** Called only while actually opening a cold snapshot, after the existing permission checks. */
  fun coldSnapshotFps(context: Context, owner: String, continuousLease: Boolean,
                      defaultFps: Int = SEEING_FPS): Int =
    snapshotFpsProbe.take(isDebuggable(context), owner, continuousLease, defaultFps)

  private fun isDebuggable(context: Context): Boolean =
    (context.applicationContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  fun registerIfDebuggable(context: Context) {
    val app = context.applicationContext
    if ((app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) == 0) return
    synchronized(this) {
      if (registered) return
      val filter = IntentFilter(ACTION)
      // Exported so the adb shell user can reach it; never registered in release builds.
      if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, filter, "android.permission.DUMP", null, Context.RECEIVER_EXPORTED)
      else app.registerReceiver(receiver, filter, "android.permission.DUMP", null)
      registered = true
    }
  }

  private val receiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action != ACTION) return
      if (!isDebuggable(context)) return
      var error: String? = null
      var firstPacketError: String? = null
      when (intent.getStringExtra("cmd")) {
        "on" -> setEnabled(context, true)
        "off" -> setEnabled(context, false)
        "snapshot-fps" -> try { snapshotFpsProbe.set(intent.getIntExtra("fps", -1)) }
          catch (_: IllegalArgumentException) { error = "INVALID_SNAPSHOT_FPS" }
        "snapshot-fps-clear" -> snapshotFpsProbe.clear()
        "first-packet" -> {
          val request = try {
            FirstPacketProbeRequest.parse(intent.getStringExtra("probeId"), intent.getStringExtra("mode"),
                intent.getIntExtra("fps", -1))
          } catch (invalid: IllegalArgumentException) { firstPacketError = invalid.message; null }
          if (request != null) {
            val handler = synchronized(MetaStreamAudio) { firstPacketHandler }
            val response = handler?.invoke(request) ?: FirstPacketProbe(request, android.os.SystemClock.elapsedRealtime())
                .snapshot("rejected", "rejected", "CAMERA_UNAVAILABLE")
            if (response["event"] == "rejected") reportFirstPacketProbe(response)
          }
        }
      }
      val result = JSONObject(mapOf("inStreamAudio" to enabled(context), "appliesOn" to "next_stream_start",
          "nextColdHostSnapshotFps" to snapshotFpsProbe.pending(), "snapshotFpsError" to error,
          "firstPacketProbeError" to firstPacketError,
          "lastFirstPacketProbe" to lastFirstPacketProbe)).toString()
      Log.i(TAG, "cmd=${intent.getStringExtra("cmd")} $result")
      if (isOrderedBroadcast) resultData = result
    }
  }
}

/** An explicit debug probe cannot be consumed by perception, warm reuse, or another app. */
internal class ColdSnapshotFpsProbe {
  private var nextFps: Int? = null

  @Synchronized fun set(fps: Int) {
    require(fps == 2 || fps == 7 || fps == 15) { "INVALID_SNAPSHOT_FPS" }
    nextFps = fps
  }
  @Synchronized fun clear() { nextFps = null }
  @Synchronized fun pending(): Int? = nextFps

  @Synchronized fun take(debuggable: Boolean, owner: String, continuousLease: Boolean,
                         defaultFps: Int = SEEING_FPS): Int {
    if (continuousLease) return SEEING_FPS
    if (!debuggable || owner != "aios.glass.host") return defaultFps
    val selected = nextFps ?: return defaultFps
    nextFps = null
    return selected
  }
}
