package local.aios.glass.audio

import android.bluetooth.*
import android.content.Context
import android.media.*
import android.os.SystemClock
import kotlinx.coroutines.*

/** One capture lease. Binder identity queries run on capture IO, never the UI callback. */
internal class X3HfpRoute(private val context: Context, val address: String) : AutoCloseable {
    private val adapter = context.getSystemService(BluetoothManager::class.java).adapter
    @Volatile private var proxy: BluetoothHeadset? = null
    private var ownedProxy: BluetoothHeadset? = null
    @Volatile private var closed = false
    @Volatile private var identityOk = false
    @Volatile private var sco = false
    @Volatile private var checkedAt = 0L
    @Volatile var input: AudioDeviceInfo? = null; private set
    @Volatile var output: AudioDeviceInfo? = null; private set
    private val audio get() = context.getSystemService(AudioManager::class.java)
    init {
        require(X3RoutePolicy.valid(address)) { "X3_AUDIO_ADDRESS_REQUIRED" }
        check(adapter?.getProfileProxy(context, object : BluetoothProfile.ServiceListener {
            override fun onServiceConnected(profile: Int, service: BluetoothProfile) = synchronized(this@X3HfpRoute) {
                if (closed) adapter.closeProfileProxy(profile, service) else {
                    ownedProxy?.takeIf { it !== service }?.let { adapter.closeProfileProxy(profile,it) }
                    ownedProxy=service as BluetoothHeadset; proxy=service
                }
            }
            override fun onServiceDisconnected(profile: Int) {proxy = null; identityOk = false; sco = false}
        }, BluetoothProfile.HEADSET) == true) { "X3_HFP_PROXY_UNAVAILABLE" }
    }
    suspend fun awaitConnected() = withTimeout(3000) {
        while(proxy == null) delay(20)
        refresh(true)
        check(identityOk) { "X3_TARGET_NOT_UNIQUE_BONDED_CONNECTED_HFP" }
    }
    fun refresh(force: Boolean = false) {
        val now = SystemClock.elapsedRealtime()
        if (!force && now - checkedAt < 100) return
        val hfp = proxy
        val ok = runCatching {
            val target = adapter.getRemoteDevice(address)
            val connected = hfp?.connectedDevices.orEmpty()
            target.bondState == BluetoothDevice.BOND_BONDED && connected.size == 1 && X3RoutePolicy.same(address, connected.single().address)
        }.getOrDefault(false)
        val audioUp = ok && runCatching { hfp!!.isAudioConnected(adapter.getRemoteDevice(address)) }.getOrDefault(false)
        identityOk = ok && !closed; sco = audioUp && !closed; checkedAt = now
    }
    private fun validIdentity() = !closed && identityOk && SystemClock.elapsedRealtime()-checkedAt <= 300
    private fun choose(devices: List<AudioDeviceInfo>, source: Boolean): AudioDeviceInfo {
        check(validIdentity()) { "X3_HFP_IDENTITY_NOT_VERIFIED" }
        return devices.filter {X3RoutePolicy.accepts(address,it.address,it.type,if(source)it.isSource else it.isSink,true)}
            .singleOrNull() ?: error("X3_SCO_ROUTE_UNAVAILABLE_OR_AMBIGUOUS")
    }
    fun communicationTarget(): AudioDeviceInfo = choose(audio.availableCommunicationDevices,false).also { output = it }
    fun selectInput(): AudioDeviceInfo = choose(audio.getDevices(AudioManager.GET_DEVICES_INPUTS).toList(),true).also {input = it}
    fun ready(): Boolean = validIdentity() && sco && audio.mode == AudioManager.MODE_IN_COMMUNICATION &&
        output?.let {expected -> audio.communicationDevice?.let {it.id==expected.id && it.type==AudioDeviceInfo.TYPE_BLUETOOTH_SCO} } == true
    fun matches(actual: AudioDeviceInfo?, expected: AudioDeviceInfo): Boolean = ready() && actual != null &&
        actual.id==expected.id && actual.type==AudioDeviceInfo.TYPE_BLUETOOTH_SCO &&
        X3RoutePolicy.accepts(address,actual.address,actual.type,if(expected.isSource)actual.isSource else actual.isSink,true)
    fun selectedOutput(): AudioDeviceInfo {check(ready()) {"X3_SCO_NOT_READY"};return output ?: error("X3_OUTPUT_NOT_SELECTED")}
    override fun close() = synchronized(this) {
        closed=true;identityOk=false;sco=false
        ownedProxy?.let {runCatching {adapter.closeProfileProxy(BluetoothProfile.HEADSET,it)}};proxy=null;ownedProxy=null
    }
    companion object {
        suspend fun bondedPeers(context: Context): List<Map<String,Any>> = withContext(Dispatchers.IO) {
            val adapter=context.getSystemService(BluetoothManager::class.java).adapter ?: return@withContext emptyList()
            suspend fun connected(profile: Int): Set<String> {
                var service: BluetoothProfile?=null
                var closed=false
                val lock=Any()
                return try {
                    check(adapter.getProfileProxy(context,object:BluetoothProfile.ServiceListener {
                        override fun onServiceConnected(p:Int,s:BluetoothProfile)=synchronized(lock) {if(closed)adapter.closeProfileProxy(p,s) else service=s}
                        override fun onServiceDisconnected(p:Int)=synchronized(lock) {service=null}
                    },profile)) {"BLUETOOTH_PROFILE_UNAVAILABLE"}
                    withTimeout(3000) {while(synchronized(lock){service==null})delay(20)}
                    synchronized(lock){service}!!.connectedDevices.map {it.address}.toSet()
                } finally {synchronized(lock){closed=true;service?.let {adapter.closeProfileProxy(profile,it)};service=null}}
            }
            val hfp=connected(BluetoothProfile.HEADSET);val a2dp=connected(BluetoothProfile.A2DP)
            adapter.bondedDevices.sortedBy {it.address}.map {mapOf("name" to (it.name ?: "Bluetooth"),"address" to it.address,
                "hfpConnected" to hfp.contains(it.address),"a2dpConnected" to a2dp.contains(it.address))}
        }
    }
}
