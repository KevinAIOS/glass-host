package local.aios.glass.speech

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.os.Build
import org.json.JSONObject

/**
 * adb hook for KWS diagnostics, registered only in debuggable builds:
 *   adb shell am broadcast -a local.aios.glass.DEBUG_KWS -p local.aios.glass --es cmd capture_start --ei seconds 30
 *   ... --es cmd capture_stop | --es cmd tune --ef boost 2.0 --ef threshold 0.25 | --es cmd tune_reset | --es cmd status
 * The result is logged under AIOS_D21_KWS_DEBUG and returned as the broadcast's result data.
 */
internal object D21KwsDebugReceiver {
    const val ACTION = "local.aios.glass.DEBUG_KWS"
    @Volatile private var registered = false

    fun registerIfDebuggable(context: Context) {
        val app = context.applicationContext
        if ((app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) == 0) return
        synchronized(this) {
            if (registered) return
            val filter = IntentFilter(ACTION)
            // Exported so the adb shell user can reach it; never registered in release builds.
            if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            else app.registerReceiver(receiver, filter)
            registered = true
        }
    }

    /** Number extras accept --ef, --ei, --ed or --es so a typo in the adb type flag still works. */
    private fun number(intent: Intent, key: String): Double? = when (val value = intent.extras?.get(key)) {
        is Number -> value.toDouble()
        is String -> value.toDoubleOrNull()
        else -> null
    }

    fun handle(context: Context, intent: Intent): Map<String, Any> = try {
        when (intent.getStringExtra("cmd")) {
            "capture_start" -> D21KwsDebugCapture.start(context, number(intent, "seconds")?.toInt() ?: 30)
            "capture_stop" -> D21KwsDebugCapture.stop("adb")
            "tune" -> {
                val current = D21VoiceCapture.kwsTuning(context)
                D21VoiceCapture.setKwsTuning(context, number(intent, "boost") ?: current.boost,
                    number(intent, "threshold") ?: current.threshold)
            }
            "tune_reset" -> D21VoiceCapture.setKwsTuning(context, D21KwsTuning.DEFAULT.boost, D21KwsTuning.DEFAULT.threshold)
            "status" -> D21VoiceCapture.snapshot()
            else -> mapOf("error" to "UNKNOWN_CMD", "cmds" to "capture_start|capture_stop|tune|tune_reset|status")
        }
    } catch (error: Throwable) {
        mapOf("error" to (error.message ?: error.javaClass.simpleName))
    }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != ACTION) return
            val result = JSONObject(handle(context, intent)).toString()
            android.util.Log.i(D21KwsDebugCapture.TAG, "cmd=${intent.getStringExtra("cmd")} $result")
            if (isOrderedBroadcast) resultData = result
        }
    }
}
