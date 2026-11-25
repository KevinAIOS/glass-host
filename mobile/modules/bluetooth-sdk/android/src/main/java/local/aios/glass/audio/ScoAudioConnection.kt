package local.aios.glass.audio

import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.SystemClock

internal data class ScoAudioObservation(val state: String, val reason: String, val sampledAt: Long) {
    fun diagnostics(): Map<String, Any> = mapOf("actualScoAudioState" to state,
        "actualScoAudioReason" to reason, "actualScoAudioVerified" to (state == "connected"),
        "actualScoSampledMonotonicMs" to sampledAt)
}

/** Android 11's routedDevice/isBluetoothScoOn do not establish that its SCO audio link is up. */
internal class ScoAudioConnection(private val context: Context, private val address: String) : AutoCloseable {
    private var adapter: BluetoothAdapter? = null
    @Volatile private var closed = false
    @Volatile private var headset: BluetoothHeadset? = null
    private var ownedHeadset: BluetoothHeadset? = null
    private var receiverRegistered = false
    private var nextQueryAt = 0L
    private var revision = 0L
    private val proxyDeadline = SystemClock.elapsedRealtime() + 8000
    private var observation = ScoAudioObservation("pending", "headset_proxy_pending", SystemClock.elapsedRealtime())
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED) return
            try {
                @Suppress("DEPRECATION") val device = intent.getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE)
                if (!address.equals(device?.address, ignoreCase = true)) return
                val state = when (intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)) {
                    BluetoothHeadset.STATE_AUDIO_CONNECTED -> "connected"
                    BluetoothHeadset.STATE_AUDIO_CONNECTING -> "connecting"
                    BluetoothHeadset.STATE_AUDIO_DISCONNECTED -> "not_connected"
                    else -> return
                }
                if (state == "connected") synchronized(this@ScoAudioConnection) {
                    // Query the current device instead of trusting a late connected event.
                    if (!closed) { nextQueryAt = 0; revision++ }
                } else update(state, "target_headset_audio_event")
            } catch (_: SecurityException) { update("unknown", "bluetooth_permission_unavailable") }
        }
    }
    private val listener = object : BluetoothProfile.ServiceListener {
        override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
            var previous: BluetoothHeadset? = null
            val accepted = synchronized(this@ScoAudioConnection) {
                if (!closed && profile == BluetoothProfile.HEADSET && proxy is BluetoothHeadset) {
                    previous = ownedHeadset; ownedHeadset = proxy
                    headset = proxy; nextQueryAt = 0; revision++
                    true
                } else false
            }
            if (!accepted) runCatching { adapter?.closeProfileProxy(profile, proxy) }
            else previous?.takeIf { it !== proxy }?.let { old -> runCatching { adapter?.closeProfileProxy(profile, old) } }
        }
        override fun onServiceDisconnected(profile: Int) {
            if (profile == BluetoothProfile.HEADSET) synchronized(this@ScoAudioConnection) {
                headset = null
                update("unknown", "headset_proxy_disconnected")
            }
        }
    }

    init {
        try {
            val bluetooth = (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
            adapter = bluetooth
            if (bluetooth == null) update("unknown", "bluetooth_adapter_unavailable")
            else {
                context.registerReceiver(receiver, IntentFilter(BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED))
                receiverRegistered = true
                if (!bluetooth.getProfileProxy(context, listener, BluetoothProfile.HEADSET))
                    update("unknown", "headset_proxy_unavailable")
            }
        } catch (_: SecurityException) { update("unknown", "bluetooth_permission_unavailable") }
        catch (_: RuntimeException) { update("unknown", "headset_api_unavailable") }
    }

    @Synchronized private fun update(state: String, reason: String) {
        if (closed) return
        val now = SystemClock.elapsedRealtime()
        observation = ScoAudioObservation(state, reason, now)
        nextQueryAt = now + 100; revision++
    }

    /** Called on the existing capture IO coroutine; broadcasts invalidate a known disconnect promptly. */
    fun sample(): ScoAudioObservation {
        val now = SystemClock.elapsedRealtime()
        val (proxy, requestedRevision) = synchronized(this) {
            if (closed) return observation
            if (headset == null && observation.state == "pending" && now >= proxyDeadline)
                observation = ScoAudioObservation("unknown", "headset_proxy_timeout", now)
            if (now < nextQueryAt) return observation
            nextQueryAt = now + 100
            val active = headset ?: return observation
            active to revision
        }
        // Binder queries stay on capture IO, outside the lock used by main-thread callbacks.
        val result = try {
            val target = adapter?.getRemoteDevice(address)
                ?: error("target_query_unavailable")
            // Official API: true proves this device's SCO audio; false also includes framework errors.
            if (proxy.isAudioConnected(target)) ScoAudioObservation("connected", "target_headset_audio_query", now)
                else ScoAudioObservation("not_confirmed", "target_headset_audio_query_false_or_error", now)
        } catch (_: SecurityException) { ScoAudioObservation("unknown", "bluetooth_permission_unavailable", now) }
        catch (_: RuntimeException) { ScoAudioObservation("unknown", "headset_api_unavailable", now) }
        return synchronized(this) {
            if (!closed && revision == requestedRevision) observation = result
            observation
        }
    }

    override fun close() {
        val proxy = synchronized(this) {
            if (closed) return
            closed = true; revision++
            observation = ScoAudioObservation("unknown", "capture_closed", SystemClock.elapsedRealtime())
            ownedHeadset.also { headset = null; ownedHeadset = null }
        }
        if (receiverRegistered) runCatching { context.unregisterReceiver(receiver) }
        proxy?.let { runCatching { adapter?.closeProfileProxy(BluetoothProfile.HEADSET, it) } }
    }
}

/** Unknown APIs preserve the existing route-only path; a known loss never downgrades to it. */
internal class ScoAudioReadiness(private val deadline: Long) {
    private var connected = false
    /** Wait before constructing an input stream; the caller supplies cancellable IO suspension. */
    suspend fun awaitReady(
        sample: () -> ScoAudioObservation,
        now: () -> Long,
        wait: suspend () -> Unit,
        ensureCurrent: () -> Unit,
    ) {
        while (true) {
            ensureCurrent()
            val observation = sample()
            // Ownership or cancellation may change during the headset Binder query.
            ensureCurrent()
            if (allows(observation, now())) return
            wait()
        }
    }

    fun allows(observation: ScoAudioObservation, now: Long): Boolean {
        if (observation.state == "connected") { connected = true; return true }
        check(!connected) { "BLUETOOTH_SCO_AUDIO_LOST" }
        if (observation.state == "unknown") return true
        check(now < deadline) { "BLUETOOTH_SCO_AUDIO_CONNECTION_TIMEOUT" }
        return false
    }
}
