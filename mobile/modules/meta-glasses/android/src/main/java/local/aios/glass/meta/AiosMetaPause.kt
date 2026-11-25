package local.aios.glass.meta

import android.content.Context

/** Same app-private persisted switch as BluetoothSdk; Meta has no dependency on that module. */
internal object AiosMetaPause {
  const val ACTION = "local.aios.glass.action.PAUSE_STATE_CHANGED"
  fun isPaused(context: Context): Boolean = context.packageName == "local.aios.glass" &&
      context.getSharedPreferences("aios_runtime_control", Context.MODE_PRIVATE).getBoolean("paused", false)
}
