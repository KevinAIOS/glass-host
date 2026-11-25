package com.mentra.bluetoothsdk.services

import android.app.PendingIntent
import local.aios.glass.AiosRuntimeControl
import local.aios.glass.AiosHostRecovery
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.LocationManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.debug.BleTraceLogger

class ForegroundService : Service() {
    companion object {
        const val CHANNEL_ID = "MentraServiceChannel"
        private const val AIOS_CONTROL_CHANNEL_ID = "AiosRuntimeControls"
        const val NOTIFICATION_ID = 1001
        const val ACTION_PAUSE_AIOS = "local.aios.glass.action.PAUSE_AIOS"
        const val ACTION_REFRESH_TYPES =
                "com.mentra.bluetoothsdk.services.action.REFRESH_FOREGROUND_SERVICE_TYPES"

        internal fun restrictedTypeFallback(isAios: Boolean, requested: Int): Int? {
            if (!isAios) return null
            val safe = requested and (ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION).inv()
            return safe.takeIf { it != 0 && it != requested }
        }

        internal fun bootstrapServiceType(): Int =
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC

        internal fun preferredServiceType(
                hasConnectedDeviceAccess: Boolean,
                hasMicrophoneAccess: Boolean,
                hasLocationAccess: Boolean,
                includeMediaPlayback: Boolean = true,
        ): Int {
            var serviceType = 0

            if (includeMediaPlayback) {
                serviceType =
                        serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            }
            if (hasConnectedDeviceAccess) {
                serviceType =
                        serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            }
            if (hasMicrophoneAccess) {
                serviceType = serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            if (hasLocationAccess) {
                serviceType = serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            }

            return if (serviceType == 0) bootstrapServiceType() else serviceType
        }
    }

    private var locationTypeRequested = false
    private var whileInUseRestricted = false
    @Volatile private var destroyed = false
    private val pauseListener: (Map<String, Any>) -> Unit = {
        android.os.Handler(mainLooper).post { if (!destroyed) startForegroundWithAutoDetectedType() }
    }

    override fun onCreate() {
        super.onCreate()
        AiosRuntimeControl.initialize(this)
        if (packageName == "local.aios.glass") AiosRuntimeControl.listeners.add(pauseListener)
        Bridge.log("ForegroundService: onCreate() called")
        BleTraceLogger.logLifecycle(this, "ForegroundService", "service_create")
        // Enter the foreground immediately with a type that has no runtime
        // prerequisites. onStartCommand() replaces this bootstrap type with the
        // eligible long-running types, deliberately omitting dataSync so Android 15's
        // six-hour dataSync timer no longer applies.
        startForegroundWithType(if (packageName == "local.aios.glass") detectServiceType() else bootstrapServiceType())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Bridge.log("ForegroundService: onStartCommand() called")
        BleTraceLogger.logLifecycle(
                this,
                "ForegroundService",
                "service_start_command",
                mapOf("action" to intent?.action, "flags" to flags, "startId" to startId)
        )
        if (intent?.action == ACTION_PAUSE_AIOS && packageName == "local.aios.glass") {
            runCatching { AiosRuntimeControl.setPaused(true) }
        }
        if (intent?.action == ACTION_REFRESH_TYPES) {
            // This action is only sent while the host Activity is foregrounded. Android 14+
            // rejects adding a while-in-use location type from the background.
            locationTypeRequested = true
            whileInUseRestricted = false
        }
        // Re-check permissions in case they changed
        startForegroundWithAutoDetectedType()
        if (packageName == "local.aios.glass") {
            AiosHostRecovery.ensureStarted(application) {
                android.os.Handler(mainLooper).post {
                    if (!destroyed) startForegroundWithAutoDetectedType()
                }
            }
        }
        return START_STICKY
    }

    private fun startForegroundWithAutoDetectedType() {
        startForegroundWithType(detectServiceType())
    }

    private fun startForegroundWithType(serviceType: Int) {
        val channelId = createNotificationChannel()

        val isAios = packageName == "local.aios.glass"
        val paused = isAios && AiosRuntimeControl.isPaused()
        val notification =
                NotificationCompat.Builder(this, channelId)
                        .setContentTitle(if (isAios) "AIOS" else "${applicationInfo.loadLabel(packageManager)} Connected")
                        .setContentText(if (!isAios) getNotificationText(serviceType) else when (AiosRuntimeControl.phase) {
                            "pausing" -> "正在暂停 AIOS…"
                            "paused" -> "AIOS 已暂停"
                            "pause_failed" -> "AIOS 未完全暂停，请打开应用检查"
                            else -> if (whileInUseRestricted) "请打开 AIOS 恢复录音" else when (AiosHostRecovery.status) {
                                "starting" -> "AIOS 正在恢复连接…"
                                "failed" -> "AIOS 恢复未完成，请打开应用检查"
                                else -> "AIOS 正在运行"
                            }
                        })
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setPriority(if (isAios) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_LOW)
                        .setOngoing(true)
                        .apply {
                            if (isAios) {
                                setCategory(NotificationCompat.CATEGORY_SERVICE)
                                setOnlyAlertOnce(true)
                                val launch = packageManager.getLaunchIntentForPackage(packageName)!!
                                val open = PendingIntent.getActivity(this@ForegroundService, 1, launch,
                                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                                setContentIntent(open)
                                val canResume = paused && AiosRuntimeControl.phase == "paused"
                                val canPause = !paused || AiosRuntimeControl.phase == "pause_failed"
                                val action = if (canResume) {
                                    AiosRuntimeControl.resumeIntent(launch)
                                    launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                                    PendingIntent.getActivity(this@ForegroundService, 2, launch,
                                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                                } else if (canPause) PendingIntent.getService(this@ForegroundService, 3,
                                    Intent(this@ForegroundService, ForegroundService::class.java).setAction(ACTION_PAUSE_AIOS),
                                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE) else null
                                if (action != null) addAction(android.R.drawable.ic_media_pause,
                                    if (canResume) "恢复 AIOS" else if (paused) "重试暂停" else "暂停 AIOS", action)
                            }
                        }
                        .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            Bridge.log(
                    "ForegroundService: Starting with type: ${getServiceTypeName(serviceType)}"
            )
            try {
                startForeground(NOTIFICATION_ID, notification, serviceType)
            } catch (error: SecurityException) {
                // A system sticky restart may retain while-in-use eligibility. Try the
                // normal mask first; degrade only after Android rejects this attempt.
                val fallback = restrictedTypeFallback(isAios, serviceType) ?: throw error
                whileInUseRestricted = true
                android.util.Log.w("AIOS:Recovery",
                    "foreground_type_restricted requested=$serviceType fallback=$fallback; open_app_required", error)
                // One bounded retry, now without either restricted type. A second
                // SecurityException propagates: do not hide unrelated permission failures.
                startForegroundWithType(fallback)
            }
        } else {
            Bridge.log("ForegroundService: Starting foreground (pre-Q, no service types)")
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun detectServiceType(): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return 0 // No service types before Android Q
        }

        // Audio prompts can be initiated by glasses while the host Activity is
        // backgrounded. mediaPlayback has no runtime prerequisite, so keep it
        // active on the existing Mentra service for the entire connected
        // session rather than trying to launch a second service after a wake
        // phrase arrives.
        Bridge.log("ForegroundService: Added mediaPlayback (supports background audio)")

        // Check Bluetooth permissions
        val hasBluetoothPermission =
                when {
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.BLUETOOTH_CONNECT
                        ) == PackageManager.PERMISSION_GRANTED
                    }
                    else -> {
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.BLUETOOTH
                        ) == PackageManager.PERMISSION_GRANTED
                    }
                }

        // These normal permissions satisfy the connectedDevice FGS prerequisite without
        // waiting for a runtime Bluetooth grant. CHANGE_WIFI_STATE is declared by the SDK;
        // CHANGE_NETWORK_STATE is also accepted when a host app already declares it.
        val hasConnectedDeviceManifestPermission =
                ContextCompat.checkSelfPermission(
                        this,
                        android.Manifest.permission.CHANGE_NETWORK_STATE
                ) == PackageManager.PERMISSION_GRANTED ||
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.CHANGE_WIFI_STATE
                        ) == PackageManager.PERMISSION_GRANTED

        // Use connectedDevice if we have either Bluetooth or a qualifying normal permission.
        // This avoids falling back to dataSync (which has a six-hour timeout on Android 15+)
        // when users deny Bluetooth permissions.
        val hasConnectedDeviceAccess =
                hasBluetoothPermission || hasConnectedDeviceManifestPermission
        if (hasConnectedDeviceAccess) {
            if (hasBluetoothPermission) {
                Bridge.log("ForegroundService: Added connectedDevice (has Bluetooth permission)")
            } else {
                Bridge.log("ForegroundService: Added connectedDevice (has network control permission)")
            }
        } else {
            Bridge.log("ForegroundService: No qualifying permission for connectedDevice")
        }

        // Check microphone permission
        val hasMicPermission =
                ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) ==
                        PackageManager.PERMISSION_GRANTED

        if (hasMicPermission) {
            Bridge.log("ForegroundService: Added microphone (has RECORD_AUDIO permission)")
        } else {
            Bridge.log("ForegroundService: No microphone permission")
        }

        val hasLocationPermission =
                ContextCompat.checkSelfPermission(
                        this,
                        android.Manifest.permission.ACCESS_FINE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED ||
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.ACCESS_COARSE_LOCATION
                        ) == PackageManager.PERMISSION_GRANTED
        val locationManager = getSystemService(LocationManager::class.java)
        val isLocationEnabled = locationManager?.isLocationEnabled == true

        val hasLocationAccess = locationTypeRequested && hasLocationPermission && isLocationEnabled
        if (hasLocationAccess) {
            Bridge.log("ForegroundService: Added location (has foreground location permission)")
        } else {
            Bridge.log(
                    "ForegroundService: No location type " +
                            "(requested=$locationTypeRequested, permission=$hasLocationPermission, enabled=$isLocationEnabled)"
            )
        }

        return preferredServiceType(
                hasConnectedDeviceAccess = hasConnectedDeviceAccess,
                hasMicrophoneAccess = hasMicPermission && !AiosRuntimeControl.isPaused() && !whileInUseRestricted,
                hasLocationAccess = hasLocationAccess && !AiosRuntimeControl.isPaused() && !whileInUseRestricted,
                includeMediaPlayback = !AiosRuntimeControl.isPaused(),
        )
    }

    private fun getNotificationText(serviceType: Int): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "Service active"

        val hasConnectedDevice =
                (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE) != 0
        val hasMicrophone = (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) != 0
        val hasLocation = (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) != 0
        val hasMediaPlayback =
                (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) != 0

        return when {
            hasConnectedDevice && hasMicrophone && hasLocation ->
                    "Glasses, microphone & location active"
            hasConnectedDevice && hasLocation -> "Smart glasses & location active"
            hasMicrophone && hasLocation -> "Microphone & location active"
            hasLocation -> "Location active"
            hasConnectedDevice && hasMicrophone -> "Glasses & microphone active"
            hasConnectedDevice -> "Smart glasses connected"
            hasMicrophone -> "Microphone active"
            hasMediaPlayback -> "Audio playback active"
            else -> "Syncing data"
        }
    }

    private fun getServiceTypeName(serviceType: Int): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "legacy"

        val types = mutableListOf<String>()
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC != 0)
                types.add("dataSync")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE != 0)
                types.add("connectedDevice")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE != 0)
                types.add("microphone")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION != 0)
                types.add("location")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK != 0)
                types.add("mediaPlayback")

        return types.joinToString("|")
    }

    private fun createNotificationChannel(): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val notificationManager = getSystemService(NotificationManager::class.java)
            if (packageName == "local.aios.glass") {
                val legacy = notificationManager.getNotificationChannel(CHANNEL_ID)
                // Android cannot raise an existing channel's importance. Migrate the old
                // app-default LOW channel, but retain an explicit user importance choice.
                val userChoice = legacy != null && (legacy.importance != NotificationManager.IMPORTANCE_LOW ||
                        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && legacy.hasUserSetImportance()))
                if (userChoice) return CHANNEL_ID
                val controls = NotificationChannel(AIOS_CONTROL_CHANNEL_ID, "AIOS 运行控制",
                    NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "常驻显示 AIOS 状态，暂停或恢复 AIOS"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(false)
                }
                // DEFAULT ranks above LOW without requesting heads-up interruption.
                // Recreating the same ID preserves subsequent user channel settings.
                notificationManager.createNotificationChannel(controls)
                return AIOS_CONTROL_CHANNEL_ID
            }
            val channel =
                    NotificationChannel(
                                    CHANNEL_ID,
                                    "${applicationInfo.loadLabel(packageManager)} Service",
                                    NotificationManager.IMPORTANCE_LOW
                            )
                            .apply { description = "Maintains connection to smart glasses" }

            notificationManager.createNotificationChannel(channel)
        }
        return CHANNEL_ID
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Removing the UI task is not the explicit AIOS pause action. No alarm/restart loop.
        BleTraceLogger.logLifecycle(this, "ForegroundService", "task_removed_keep_running")
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        destroyed = true
        AiosRuntimeControl.listeners.remove(pauseListener)
        BleTraceLogger.logLifecycle(this, "ForegroundService", "service_destroy")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
