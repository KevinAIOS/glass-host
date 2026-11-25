package local.aios.glass.meta

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder

/** Visible lifetime for continuous wearable capture; stopping it cancels its owner. */
class MetaMediaService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") { stopCapture?.invoke(); return START_NOT_STICKY }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("aios-glass-media", "AIOS media", NotificationManager.IMPORTANCE_LOW))
        val stop = PendingIntent.getService(this, 0, Intent(this, MetaMediaService::class.java).setAction("stop"), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = Notification.Builder(this, "aios-glass-media")
            .setSmallIcon(android.R.drawable.presence_video_online).setContentTitle("AIOS")
            .setContentText(if (resources.configuration.locales[0].language == "zh") "眼镜视频正在使用中" else "Glasses video is active")
            .setOngoing(true).addAction(Notification.Action.Builder(null, if (resources.configuration.locales[0].language == "zh") "停止" else "Stop", stop).build()).build()
        startForeground(1313, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or
            if (intent?.getBooleanExtra("audio", false) == true) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        return START_NOT_STICKY
    }
    override fun onTaskRemoved(rootIntent: Intent?) {
        // Removing AIOS's UI is not an explicit stop. Process death still ends media;
        // START_NOT_STICKY deliberately does not replay recordings or live streams.
        if (stopCaptureOnTaskRemoved(packageName)) stopCapture?.invoke()
        super.onTaskRemoved(rootIntent)
    }
    override fun onDestroy() { stopCapture?.invoke(); super.onDestroy() }
    companion object {
        internal fun stopCaptureOnTaskRemoved(packageName: String): Boolean = packageName != "local.aios.glass"
        private var stopCapture: (() -> Unit)? = null
        fun begin(context: Context, audio: Boolean, stop: () -> Unit) {
            stopCapture = stop
            context.startForegroundService(Intent(context, MetaMediaService::class.java).putExtra("audio", audio))
        }
        fun finish(context: Context) { stopCapture = null; context.stopService(Intent(context, MetaMediaService::class.java)) }
    }
}
