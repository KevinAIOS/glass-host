package local.aios.glass.location

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Handler
import android.os.Looper
import android.os.Bundle
import com.mentra.bluetoothsdk.Bridge
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Android platform GPS/network providers. Does not require Google Play Services. */
class LocalLocation(context: Context) {
    private val context = context.applicationContext
    private val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private val handler = Handler(Looper.getMainLooper())
    private val pending = mutableMapOf<String, () -> Unit>()
    private var stream: LocationListener? = null
    private fun permission() {
        local.aios.glass.AiosRuntimeControl.requireRunning()
        check(context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) { "LOCATION_PERMISSION_REQUIRED" }
    }
    private fun providers(): List<String> = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).filter { manager.isProviderEnabled(it) }
    private fun data(value: Location): Map<String, Any> = mapOf("lat" to value.latitude, "lng" to value.longitude,
        "accuracy" to value.accuracy.toDouble(), "timestamp" to value.time, "mock" to value.isFromMockProvider)
    suspend fun get(id: String): Map<String, Any> = suspendCancellableCoroutine { continuation ->
        onMain {
            var listener: LocationListener? = null
            var timeout: Runnable? = null
            var done = false
            fun finish(value: Location?, error: Throwable?) {
                if (done) return
                done = true
                pending.remove(id)
                timeout?.let { handler.removeCallbacks(it) }
                listener?.let { manager.removeUpdates(it) }
                if (!continuation.isActive) return
                if (value != null) continuation.resume(data(value))
                else continuation.resumeWithException(error ?: IllegalStateException("LOCATION_UNAVAILABLE"))
            }
            try {
                if (!continuation.isActive) return@onMain
                permission()
                check(!pending.containsKey(id)) { "LOCATION_REQUEST_DUPLICATE" }
                val sources = providers()
                check(sources.isNotEmpty()) { "LOCATION_PROVIDERS_DISABLED" }
                val cached = sources.mapNotNull { manager.getLastKnownLocation(it) }
                    .filter { System.currentTimeMillis() - it.time in 0..60000 }.maxByOrNull { it.time }
                if (cached != null) { finish(cached, null); return@onMain }
                listener = object: LocationListener {
                    override fun onLocationChanged(location: Location) { finish(location, null) }
                    override fun onProviderEnabled(provider: String) {}
                    override fun onProviderDisabled(provider: String) {}
                    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
                }
                pending[id] = { finish(null, IllegalStateException("LOCATION_CANCELLED")) }
                timeout = Runnable { finish(null, IllegalStateException("LOCATION_TIMEOUT")) }
                handler.postDelayed(timeout!!, 15000)
                for (provider in sources) manager.requestLocationUpdates(provider, 0L, 0f, listener!!, Looper.getMainLooper())
            } catch (error: Exception) { finish(null, error) }
        }
        continuation.invokeOnCancellation { cancel(id) }
    }
    private fun onMain(action: () -> Unit) { if (Looper.myLooper() == Looper.getMainLooper()) action() else handler.post { action() } }
    fun cancel(id: String) { onMain { pending[id]?.invoke() } }
    fun setTier(tier: String) {
        stream?.let { manager.removeUpdates(it) }; stream = null
        if (tier == "off") return
        permission()
        val sources = providers();check(sources.isNotEmpty()) { "LOCATION_PROVIDERS_DISABLED" }
        val interval = when(tier) { "realtime" -> 1000L; "high" -> 5000L; "low" -> 30000L; else -> 60000L }
        val listener = object: LocationListener {
            override fun onLocationChanged(location: Location) { Bridge.sendTypedMessage("local_location", data(location)) }
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }
        try {
            stream = listener
            for(provider in sources) manager.requestLocationUpdates(provider, interval, 0f, listener, Looper.getMainLooper())
        } catch(error: Exception) { manager.removeUpdates(listener); stream = null; throw error }
    }
    fun close() { onMain { pending.values.toList().forEach { it() }; setTier("off") } }
}
