package local.aios.glass.meta

import android.app.Activity
import android.app.ActivityManager
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.widget.TextView

/** User-requested recovery in a separate process, so DAT starts in a fresh Host. */
class HostRestartActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // This activity is private. Never accept a launch target or arbitrary PID from an intent.
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val main = (getSystemService(ACTIVITY_SERVICE) as ActivityManager).runningAppProcesses
      ?.firstOrNull { it.processName == packageName && it.uid == Process.myUid() }
    check(applicationInfo.processName != android.app.Application.getProcessName()) { "RECOVERY_REQUIRES_SEPARATE_PROCESS" }
    setContentView(TextView(this).apply {
      text = if (resources.configuration.locales[0].language == "zh") "正在重新打开 AIOS…" else "Reopening AIOS…"
      gravity = android.view.Gravity.CENTER
      textSize = 20f
    })
    if (launch == null) { finish(); return }
    if (main != null) Process.killProcess(main.pid)
    Handler(Looper.getMainLooper()).postDelayed({
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
      startActivity(launch)
      finishAndRemoveTask()
      Process.killProcess(Process.myPid())
    }, 500)
  }
}
