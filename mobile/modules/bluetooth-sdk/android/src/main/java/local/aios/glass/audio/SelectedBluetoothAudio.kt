package local.aios.glass.audio

import android.Manifest
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.*
import android.os.Build
import android.os.SystemClock
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import kotlinx.coroutines.*

/**
 * Phone Bluetooth transport for a selected external wearable. The phone's own
 * microphone is used only by [GlassesScoPolicy]'s explicit fallback (glasses
 * off the head, or their call audio link kept dropping), never as a silent default.
 */
object SelectedBluetoothAudio {
    @Volatile var enabled = false
        private set
    @Volatile var aecEnabled = false
        private set
    @Volatile private var aecAvailable = false
    @Volatile private var aecStatus = "not_probed"
    @Volatile private var targetName: String? = null
    @Volatile private var targetAddress: String? = null
    @Volatile private var x3Route: X3HfpRoute? = null
    @Volatile private var routeIdentityVerified = false
    private val x3AudioGeneration = java.util.concurrent.atomic.AtomicLong(0)
    @Volatile private var required = false
    /** Retry interval while the glasses' audio is missing; a new Bluetooth audio device cuts it short. */
    private const val RETRY_MS = 3000L
    /** After a Bluetooth audio device appears (HFP up after unfold/reconnect), let the route settle this long. */
    private const val DEVICE_ADDED_SETTLE_MS = 250L
    /** A call or another app took the audio: end this capture; the retry loop takes it back afterwards. */
    @Volatile private var focusLost = false
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var capture: Job? = null
    private val mediaPlayback = MediaPlaybackCaptureGate(
        drainCapture = {
            // AudioRecord is nonblocking; cancellation runs its existing finally
            // (focus/route/recorder release) before media is allowed to start.
            val previous = capture
            withTimeout(2500) { previous?.cancelAndJoin() }
            if (capture === previous) capture = null
            publish("waiting", mapOf("reason" to "media_output_owns_audio_route"))
        },
        resumeCapture = { resumeCaptureAfterMedia() },
    )

    /** Caller is the Main-confined selected URL player. SCO playback shares its
     * established call route and does not suspend capture (including X3).
     */
    internal suspend fun acquirePlaybackRoute(target: AudioDeviceInfo): AutoCloseable? =
        if (target.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) mediaPlayback.acquire() else null
    @Volatile private var generation = 0L
    @Volatile private var status: Map<String, Any> = mapOf("state" to "idle")
    @Volatile private var scoObservation = ScoAudioObservation("unknown", "capture_inactive", 0)
    private val scoPolicy = GlassesScoPolicy()
    /** Signalled when Android registers a Bluetooth audio device, so a waiting retry starts at once. */
    private val bluetoothDeviceAdded = kotlinx.coroutines.channels.Channel<Unit>(kotlinx.coroutines.channels.Channel.CONFLATED)
    @Volatile private var deviceCallbackRegistered = false
    /** The route the current (or last) capture attempt chose; "idle" when none runs. */
    @Volatile private var activeRoute: RouteDecision? = null
    @Volatile private var lastLogged = ""
    private val manager get() = Bridge.getContext().getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private fun identity(device: AudioDeviceInfo) = AudioRouteIdentity(device.productName.toString(), device.address, device.type)

    fun output(): AudioDeviceInfo? = output(allowMissing = false)

    /** Sample-only absence check; replies and capture retain strict route selection. */
    fun sampleOutput(): AudioDeviceInfo? = output(allowMissing = true)

    private fun output(allowMissing: Boolean): AudioDeviceInfo? {
        if (!enabled) return null
        if (targetAddress != null) {
            check(routeIdentityVerified) { "X3_CAPTURE_ROUTE_NOT_VERIFIED" }
            return x3Route?.selectedOutput() ?: error("X3_SCO_NOT_READY")
        }
        // Phone-mic fallback never enters call mode, so speech goes to the glasses over A2DP (USAGE_MEDIA).
        val type = if (activeRoute?.route != CaptureRoute.PHONE_MIC_FALLBACK &&
            manager.mode == AudioManager.MODE_IN_COMMUNICATION) AudioDeviceInfo.TYPE_BLUETOOTH_SCO
            else AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
        val devices = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val selected = if (allowMissing) {
            AudioRouteIdentity.selectOptionalOutput(devices.map(::identity), targetName, type) ?: return null
        } else AudioRouteIdentity.selectOutput(devices.map(::identity), targetName, type)
        return devices.first { identity(it) == selected }
    }

    fun acceptsOutput(actual: AudioDeviceInfo?, expected: AudioDeviceInfo): Boolean =
        if (targetAddress != null) enabled && routeIdentityVerified && x3Route?.matches(actual, expected) == true else enabled && (expected.productName.toString() == targetName ||
            expected.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || expected.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) &&
            matches(actual, expected)

    fun recordOutput(expected: AudioDeviceInfo) {
        Bridge.getContext().getSharedPreferences("aios_audio_route", Context.MODE_PRIVATE).edit()
            .putString("output", org.json.JSONObject(mapOf("name" to expected.productName.toString(),
                "address" to expected.address, "type" to expected.type, "timestamp" to System.currentTimeMillis(),
                "verifiedMonotonicMs" to SystemClock.elapsedRealtime())).toString()).apply()
    }

    @Synchronized fun configure(active: Boolean, name: String?) {
        val normalized = name?.trim()?.takeIf { it.isNotEmpty() }
        if (enabled == active && targetName == normalized && targetAddress == null) return
        if (targetAddress != null) stopStrictPlayback()
        targetAddress = null; routeIdentityVerified = false
        enabled = active
        targetName = normalized
        // Who needs the microphone does not change when the glasses reconnect: keep
        // `required`, so capture resumes on its own once the selected glasses are back.
        restart()
    }

    @Synchronized fun configureX3(active: Boolean, address: String?, name: String?) {
        if (!active && targetAddress == null) return // A stale X3 disable must not change Meta.
        if (active) require(android.os.Build.VERSION.SDK_INT >= 31 && X3RoutePolicy.valid(address)) { "X3_VALID_AUDIO_ADDRESS_REQUIRED" }
        val next = if (active) address!!.uppercase() else null
        if (enabled == active && targetAddress == next && targetName == name) return
        stopStrictPlayback(); routeIdentityVerified = false
        targetAddress = next; targetName = name; enabled = active
        restart()
    }
    private fun stopStrictPlayback() {
        SelectedBluetoothPlayer.stopAll()
        local.aios.glass.speech.D21VoicePlayback.cancel()
        local.aios.glass.speech.D21VoicePlayback.stopSample()
    }
    suspend fun bondedAudioPeers(): List<Map<String, Any>> = X3HfpRoute.bondedPeers(Bridge.getContext())

    /** DAT wear signal (donState: donned/doffed/unknown, hingeState: open/closed/unknown). */
    @Synchronized fun setWearState(donState: String?, hingeState: String?) {
        val changed = scoPolicy.wear(GlassesScoPolicy.normalizeDon(donState), GlassesScoPolicy.normalizeHinge(hingeState))
        if (!changed) return
        logRoute("wear_changed")
        // Back on: leave the phone mic and ask for SCO again. Off the head: a working SCO link
        // keeps running until the glasses end it (see GlassesScoPolicy.leaves).
        if (required && enabled && !local.aios.glass.AiosRuntimeControl.isPaused() && scoPolicy.leaves(activeRoute?.route, SystemClock.elapsedRealtime())) restart()
    }

    @Synchronized fun setRequired(value: Boolean) {
        val admitted = value && !local.aios.glass.AiosRuntimeControl.isPaused()
        if (required == admitted) return
        required = admitted
        restart()
    }

    private fun restart() {
        val epoch = ++generation
        x3AudioGeneration.incrementAndGet()
        routeIdentityVerified = false
        if (targetAddress != null) stopStrictPlayback()
        scope.launch {
            if (epoch != generation) return@launch
            val previous = capture
            previous?.cancelAndJoin()
            if (epoch != generation || capture !== previous) return@launch
            capture = null
            startCaptureIfNeeded(epoch)
        }
    }

    /** Ending media ownership is not a device change. Do not invalidate X3's
     * route or cancel playback that may now belong to a newly selected device.
     */
    private fun resumeCaptureAfterMedia() {
        val epoch = generation
        scope.launch {
            val previous = capture
            if (previous?.isActive == true) return@launch
            previous?.join() // An acquisition timeout must not overlap old cleanup.
            if (epoch != generation || capture !== previous) return@launch
            capture = null
            startCaptureIfNeeded(epoch)
        }
    }

    private fun startCaptureIfNeeded(epoch: Long) {
        if (epoch != generation || capture != null) return
        if (required && enabled && !mediaPlayback.blocksCapture && !local.aios.glass.AiosRuntimeControl.isPaused()) capture = scope.launch {
            registerDeviceCallback()
            // The glasses' audio link often comes up after the assistant asked for it, and
            // can drop and return later: keep trying while capture is wanted, never give up.
            while (isActive && epoch == generation && required && enabled && !local.aios.glass.AiosRuntimeControl.isPaused()) {
                // Devices that appeared before this attempt are already visible to it.
                bluetoothDeviceAdded.tryReceive()
                record(epoch)
                // Switching to the phone microphone need not wait out the glasses retry interval.
                if (isActive && epoch == generation && required && enabled && !local.aios.glass.AiosRuntimeControl.isPaused()) {
                    if (targetAddress == null && scoPolicy.decide(SystemClock.elapsedRealtime()).route == CaptureRoute.PHONE_MIC_FALLBACK) delay(300)
                    else if (withTimeoutOrNull(RETRY_MS) { bluetoothDeviceAdded.receive() } != null) {
                        // HFP just came up (e.g. glasses unfolded): retry now instead of after RETRY_MS.
                        logRoute("bluetooth_device_added")
                        delay(DEVICE_ADDED_SETTLE_MS)
                    }
                }
            }
        }
        else { activeRoute = null; publish("idle") }
    }

    /** Main thread. Bluetooth audio devices appearing wake the retry loop; registered once per process. */
    private fun registerDeviceCallback() {
        if (deviceCallbackRegistered) return
        deviceCallbackRegistered = runCatching {
            manager.registerAudioDeviceCallback(object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
                    if (addedDevices.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP })
                        bluetoothDeviceAdded.trySend(Unit)
                }
            }, android.os.Handler(android.os.Looper.getMainLooper()))
        }.isSuccess
    }

    suspend fun awaitAiosStopped() = withContext(Dispatchers.Main.immediate) {
        withTimeout(2500) {
            check(local.aios.glass.AiosRuntimeControl.isPaused()) { "AIOS_NOT_PAUSED" }
            setRequired(false)
            capture?.join()
            check(!required) { "AIOS_CAPTURE_NOT_STOPPED" }
        }
    }

    fun snapshot(): Map<String, Any> = status + mapOf("targetAddress" to (targetAddress ?: ""), "strictTarget" to (targetAddress != null),
        "generation" to (if (targetAddress != null) x3AudioGeneration.get() else generation), "routeIdentityVerified" to (routeIdentityVerified && x3Route?.ready() == true),
        "actualInputAddress" to (x3Route?.input?.address ?: ""), "actualOutputAddress" to (x3Route?.output?.address ?: ""),
        "actualInputId" to (x3Route?.input?.id ?: -1), "actualOutputId" to (x3Route?.output?.id ?: -1), "enabled" to enabled, "targetName" to (targetName ?: ""),
        "captureGeneration" to generation,
        "aecAvailable" to aecAvailable, "aecEnabled" to aecEnabled, "aecStatus" to aecStatus,
        "fullDuplexVerified" to false, "duplex" to if (aecEnabled) "aec_enabled_unverified" else "half_duplex") + scoDiagnostics()

    fun scoDiagnostics(): Map<String, Any> = scoObservation.diagnostics() + routeDiagnostics()

    /** route=glasses_sco|phone_mic_fallback|idle, plus why, the SCO cooldown and the wear signal. */
    fun routeDiagnostics(): Map<String, Any> {
        val now = SystemClock.elapsedRealtime()
        val active = activeRoute
        return mapOf("route" to (active?.route?.label ?: "idle"), "routeReason" to (active?.reason ?: "none"),
            "source" to when (active?.route) { CaptureRoute.PHONE_MIC_FALLBACK -> "phone_mic"; CaptureRoute.GLASSES_SCO -> "glasses_sco"; null -> "none" },
            "scoCooldownRemainingMs" to scoPolicy.cooldownRemainingMs(now), "scoLastVerdict" to scoPolicy.lastVerdict,
            "scoDropsInWindow" to scoPolicy.dropsInWindow(now), "scoDropsTotal" to scoPolicy.totalDrops,
            "scoHandshakeDrops" to scoPolicy.handshakeDrops,
            "glassesDonState" to scoPolicy.donState, "glassesHingeState" to scoPolicy.hingeState)
    }

    private fun logRoute(event: String) {
        runCatching { android.util.Log.i("AIOS_AUDIO_ROUTE", org.json.JSONObject(mapOf("event" to event) + status + routeDiagnostics()).toString()) }
    }

    private fun publish(state: String, extra: Map<String, Any> = emptyMap()) {
        status = mapOf("state" to state, "timestamp" to System.currentTimeMillis()) + extra + routeDiagnostics()
        val key = "$state/${activeRoute?.route}"
        if (key != lastLogged || state == "error" || state == "unstable") { lastLogged = key; logRoute("publish") }
        // Bounded diagnostics contain route identity and counters, never recorded speech.
        Bridge.getContext().getSharedPreferences("aios_audio_route", Context.MODE_PRIVATE).edit()
            .putString("snapshot", org.json.JSONObject(snapshot()).toString()).apply()
        local.aios.glass.speech.D21VoiceCapture.recordHealth("audio_route_$state")
        Bridge.sendTypedMessage("mic_health", status + mapOf("reason" to "bluetooth_$state"))
    }

    private fun input(): AudioDeviceInfo {
        if (targetAddress != null) return x3Route?.selectInput() ?: error("X3_HFP_LEASE_MISSING")
        val devices = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val selected = AudioRouteIdentity.selectInput(devices.map(::identity), outputs.map(::identity), targetName)
        return devices.first { identity(it) == selected }
    }

    /**
     * API 31+: the glasses' call channel among the devices the system can route a call to. It is listed
     * as soon as HFP is connected, while the SCO microphone input only appears once it is the
     * communication device, so this is chosen first (same rule as [input]: never the phone's own mic).
     */
    @android.annotation.TargetApi(31)
    private fun communicationTarget(): AudioDeviceInfo {
        if (targetAddress != null) return x3Route?.communicationTarget() ?: error("X3_HFP_LEASE_MISSING")
        val candidates = manager.availableCommunicationDevices
        val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val selected = AudioRouteIdentity.selectInput(candidates.map(::identity), outputs.map(::identity), targetName)
        return candidates.first { identity(it) == selected }
    }

    /** After setCommunicationDevice: wait for the glasses' SCO input to be registered, then select it strictly. */
    private suspend fun awaitInput(epoch: Long): AudioDeviceInfo {
        val deadline = SystemClock.elapsedRealtime() + 4000
        while (SystemClock.elapsedRealtime() < deadline) {
            currentCoroutineContext().ensureActive()
            if (epoch != generation || !required || !enabled) throw CancellationException("Bluetooth capture ownership changed")
            x3Route?.refresh()
            runCatching { input() }.getOrNull()?.let { return it }
            delay(50)
        }
        return input()   // still absent: the detailed TARGET_BLUETOOTH_ROUTE_UNAVAILABLE_OR_AMBIGUOUS error
    }

    private fun matches(actual: AudioDeviceInfo?, expected: AudioDeviceInfo): Boolean =
        if (targetAddress != null) x3Route?.matches(actual, expected) == true else identity(expected).matches(actual?.let(::identity))

    private suspend fun record(epoch: Long) {
        val decision = if (targetAddress != null) RouteDecision(CaptureRoute.GLASSES_SCO, "x3_explicit_target_no_phone_fallback") else scoPolicy.decide(SystemClock.elapsedRealtime())
        activeRoute = decision
        if (decision.route == CaptureRoute.PHONE_MIC_FALLBACK) waitForGlasses(epoch, decision.reason) else recordGlassesSco(epoch)
    }

    /**
     * Voice input comes from the glasses only, never the phone's own microphone. While the glasses
     * refuse their call audio (off the head, or the link flapping), capture waits and asks again
     * once the policy allows it.
     */
    private suspend fun waitForGlasses(epoch: Long, reason: String) {
        publish("waiting", mapOf("reason" to reason))
        while (currentCoroutineContext().isActive && epoch == generation && required && enabled && !local.aios.glass.AiosRuntimeControl.isPaused() &&
            scoPolicy.decide(SystemClock.elapsedRealtime()).route == CaptureRoute.PHONE_MIC_FALLBACK) delay(500)
    }

    /**
     * Counts the glasses' call audio link dropping while this capture owns it.
     * Both broadcasts report the same drop; [GlassesScoPolicy] counts edges, so
     * each drop counts once. The sticky replay at registration is ignored.
     */
    private fun scoDropMonitor(address: String): BroadcastReceiver {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent == null || isInitialStickyBroadcast) return
                val connected: Boolean = when (intent.action) {
                    AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED -> when (intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -2)) {
                        AudioManager.SCO_AUDIO_STATE_CONNECTED -> true
                        AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> false
                        else -> return
                    }
                    BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED -> {
                        val device = runCatching {
                            @Suppress("DEPRECATION") intent.getParcelableExtra<android.bluetooth.BluetoothDevice>(android.bluetooth.BluetoothDevice.EXTRA_DEVICE)?.address
                        }.getOrNull()
                        if (device != null && address.isNotBlank() && !address.equals(device, ignoreCase = true)) return
                        when (intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)) {
                            BluetoothHeadset.STATE_AUDIO_CONNECTED -> true
                            BluetoothHeadset.STATE_AUDIO_DISCONNECTED -> false
                            else -> return
                        }
                    }
                    else -> return
                }
                if (connected) scoPolicy.scoConnected()
                else if (scoPolicy.scoDisconnected(SystemClock.elapsedRealtime())) logRoute("sco_unstable")
            }
        }
        val filter = IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED).apply { addAction(BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED) }
        val context = Bridge.getContext()
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
        else context.registerReceiver(receiver, filter)
        return receiver
    }

    @Suppress("DEPRECATION")
    private suspend fun recordGlassesSco(epoch: Long) = withContext(Dispatchers.IO) {
        val audio = manager
        val strictAddress = targetAddress
        val strictGeneration = if (strictAddress != null) x3AudioGeneration.incrementAndGet() else generation
        var strictLease: X3HfpRoute? = null
        var recorder: AudioRecord? = null
        var echoCanceler: android.media.audiofx.AcousticEchoCanceler? = null
        var scoConnection: ScoAudioConnection? = null
        var dropMonitor: BroadcastReceiver? = null
        var ownsRoute = false
        var previousMode = AudioManager.MODE_NORMAL
        var focus: AudioFocusRequest? = null
        var accepted = 0L
        var bytes = 0L
        var clockWaitCount = 0
        var clockWaitMaxMs = 0.0
        var clockWaitTotalMs = 0.0
        try {
            check(Bridge.getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                "MICROPHONE_PERMISSION_DENIED"
            }
            if (strictAddress != null) {
                strictLease = X3HfpRoute(Bridge.getContext(), strictAddress)
                strictLease.awaitConnected()
                ensureActive()
                if (epoch != generation || targetAddress != strictAddress) throw CancellationException("X3 target changed")
                x3Route = strictLease
            }
            // API 31+ activates the call channel first; its microphone input does not exist before that.
            val callTarget = if (Build.VERSION.SDK_INT >= 31) communicationTarget() else null
            val announce = callTarget ?: input()
            scoObservation = ScoAudioObservation("unknown", "api31_route_only", SystemClock.elapsedRealtime())
            if (Build.VERSION.SDK_INT <= 30) {
                scoConnection = ScoAudioConnection(Bridge.getContext(), announce.address)
                scoObservation = scoConnection.sample()
            }
            check(audio.mode != AudioManager.MODE_IN_CALL && audio.mode != AudioManager.MODE_IN_COMMUNICATION) { "AUDIO_ROUTE_BUSY" }
            publish("starting", mapOf("name" to announce.productName.toString(), "address" to announce.address))
            focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).build())
                .setOnAudioFocusChangeListener({ change ->
                    if (change < 0) focusLost = true
                }, android.os.Handler(android.os.Looper.getMainLooper())).build()
            focusLost = false
            check(audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { "AUDIO_FOCUS_DENIED" }
            previousMode = audio.mode
            if (strictAddress == null) {
                scoPolicy.attemptStarted(SystemClock.elapsedRealtime())
                dropMonitor = runCatching { scoDropMonitor(announce.address) }.getOrNull()
            }
            ownsRoute = true
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= 31) {
                check(audio.setCommunicationDevice(callTarget!!)) { "BLUETOOTH_ROUTE_REJECTED" }
            } else {
                audio.startBluetoothSco()
                audio.isBluetoothScoOn = true
            }
            strictLease?.let { lease -> withTimeout(4500) {
                while (true) {
                    ensureActive(); if (epoch != generation) throw CancellationException("X3 target changed")
                    lease.refresh(); if (lease.ready()) break; delay(20)
                }
            } }
            val expected = if (Build.VERSION.SDK_INT >= 31) awaitInput(epoch) else announce
            val scoReadiness = ScoAudioReadiness(SystemClock.elapsedRealtime() + 8000)
            scoConnection?.let { connection ->
                // startBluetoothSco is asynchronous. Do not open AudioRecord against the
                // pre-connection input path; wait on capture IO for the exact target's SCO.
                scoReadiness.awaitReady(
                    sample = {
                        val previous = scoObservation
                        scoObservation = connection.sample()
                        if (previous.state != scoObservation.state || previous.reason != scoObservation.reason)
                            publish("starting", mapOf("name" to expected.productName.toString(),
                                "address" to expected.address, "type" to expected.type))
                        scoObservation
                    },
                    now = SystemClock::elapsedRealtime,
                    wait = { delay(10) },
                    ensureCurrent = {
                        ensureActive()
                        if (epoch != generation || !required || !enabled)
                            throw CancellationException("Bluetooth capture ownership changed")
                        check(!scoPolicy.unstable(SystemClock.elapsedRealtime())) { "BLUETOOTH_SCO_UNSTABLE" }
                        check(audio.mode == AudioManager.MODE_IN_COMMUNICATION) { "MICROPHONE_COMMUNICATION_ROUTE_INTERRUPTED" }
                        check(!audio.isMicrophoneMute) { "MICROPHONE_CAPTURE_MUTED" }
                    },
                )
            }
            recorder = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(maxOf(6400, AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT) * 2))
                .build()
            check(recorder.state == AudioRecord.STATE_INITIALIZED && recorder.setPreferredDevice(expected)) { "MICROPHONE_ROUTE_REJECTED" }
            aecAvailable = android.media.audiofx.AcousticEchoCanceler.isAvailable()
            aecEnabled = false
            aecStatus = if (aecAvailable) "create_failed" else "unavailable"
            if (aecAvailable) {
                runCatching {
                    echoCanceler = android.media.audiofx.AcousticEchoCanceler.create(recorder.audioSessionId)
                    echoCanceler?.let {
                        val result = it.setEnabled(true)
                        aecEnabled = result == android.media.audiofx.AudioEffect.SUCCESS && it.enabled
                        aecStatus = if (aecEnabled) "enabled_unverified" else "enable_rejected"
                    }
                }.onFailure { aecStatus = "error_${it.javaClass.simpleName}" }
            }
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "MICROPHONE_START_FAILED" }
            val deadline = SystemClock.elapsedRealtime() + 8000
            val buffer = ByteArray(640)
            var verified = false
            // Count every successful read, including samples discarded during route startup.
            val sampleClock = PcmSampleClock(java.util.UUID.randomUUID().toString())
            val timestamp = android.media.AudioTimestamp()
            while (currentCoroutineContext().isActive && epoch == generation && required && enabled && !local.aios.glass.AiosRuntimeControl.isPaused()) {
                check(!focusLost) { "AUDIO_FOCUS_LOST" }
                if (strictLease != null) {
                    strictLease.refresh()
                    check(strictLease.ready()) { "X3_SCO_ROUTE_LOST" }
                } else check(!scoPolicy.unstable(SystemClock.elapsedRealtime())) { "BLUETOOTH_SCO_UNSTABLE" }
                check(audio.mode == AudioManager.MODE_IN_COMMUNICATION) { "MICROPHONE_COMMUNICATION_ROUTE_INTERRUPTED" }
                check(!audio.isMicrophoneMute) { "MICROPHONE_CAPTURE_MUTED" }
                check(recorder.activeRecordingConfiguration?.isClientSilenced != true) { "MICROPHONE_CAPTURE_SILENCED" }
                val count = recorder.read(buffer, 0, buffer.size, AudioRecord.READ_NON_BLOCKING)
                val readCompletedMonotonicMs = SystemClock.elapsedRealtime()
                val sampleTime = if (count > 0) {
                    val timestampCode = runCatching { recorder.getTimestamp(timestamp, android.media.AudioTimestamp.TIMEBASE_MONOTONIC) }.getOrDefault(-10000)
                    val available = timestampCode == AudioRecord.SUCCESS
                    val frame = if (available) timestamp.framePosition else null
                    val capturedMs = if (available) timestamp.nanoTime.toDouble() / 1_000_000.0 else null
                    val initial = sampleClock.read(count / 2, frame, capturedMs, System.nanoTime().toDouble() / 1_000_000.0, timestampCode)
                    val waitMs = if (strictLease != null) x3SampleClockWaitMillis(initial) else null
                    if (waitMs != null) {
                        val beforeWait = System.nanoTime().toDouble() / 1_000_000.0
                        delay(waitMs)
                        ensureActive()
                        if (epoch != generation || !required || !enabled || local.aios.glass.AiosRuntimeControl.isPaused())
                            throw CancellationException("X3 capture changed during timestamp wait")
                        check(!focusLost) { "AUDIO_FOCUS_LOST" }
                        strictLease?.let { it.refresh(); check(it.ready()) { "X3_SCO_ROUTE_LOST" } }
                        check(audio.mode == AudioManager.MODE_IN_COMMUNICATION) { "MICROPHONE_COMMUNICATION_ROUTE_INTERRUPTED" }
                        val afterWait = System.nanoTime().toDouble() / 1_000_000.0
                        val actualWaitMs = afterWait - beforeWait
                        clockWaitMaxMs = maxOf(clockWaitMaxMs, actualWaitMs)
                        clockWaitTotalMs += actualWaitMs
                        val checked = sampleClock.certify(frame, capturedMs, afterWait, timestampCode)
                        if (clockWaitCount++ < 8) android.util.Log.i("AIOS_X3_AUDIO_CLOCK_WAIT",
                            "requested_ms=$waitMs actual_ms=$actualWaitMs ready=${checked["captureTimestampStatus"] == "ready"}")
                        checked
                    } else initial
                } else emptyMap<String, Any>()
                if (strictLease == null && local.aios.glass.speech.D21KwsDebugCapture.active) local.aios.glass.speech.D21KwsDebugCapture.noteRead(
                    buffer, count, recorder.recordingState, recorder.audioSessionId)
                check(count >= 0) { "MICROPHONE_READ_FAILED_$count" }
                val routed = matches(recorder.routedDevice, expected)
                val scoReady = scoConnection?.let {
                    val previous = scoObservation
                    scoObservation = it.sample()
                    val allowed = scoReadiness.allows(scoObservation, SystemClock.elapsedRealtime())
                    if (previous.state != scoObservation.state || previous.reason != scoObservation.reason)
                        publish(if (verified) "recording" else "starting", mapOf("name" to expected.productName.toString(),
                            "address" to expected.address, "type" to expected.type, "sampleRate" to recorder.sampleRate,
                            "chunks" to accepted, "bytes" to bytes))
                    allowed
                } ?: true
                if (!routed) {
                    check(!verified) { "MICROPHONE_ROUTE_LOST" }
                    check(SystemClock.elapsedRealtime() < deadline) { "MICROPHONE_ROUTE_TIMEOUT" }
                    // Discard startup samples until the actual route is the selected wearable.
                } else if (scoReady && count > 0) {
                    if (!verified) {
                        verified = true
                        if (strictLease != null) routeIdentityVerified = true
                        publish("recording", mapOf("name" to expected.productName.toString(), "address" to expected.address,
                            "type" to expected.type, "sampleRate" to recorder.sampleRate, "sessionId" to recorder.audioSessionId))
                    }
                    ensureActive()
                    if (epoch != generation || !required) break
                    val pcm = buffer.copyOf(count)
                    if (local.aios.glass.speech.D21KwsDebugCapture.active) local.aios.glass.speech.D21KwsDebugCapture.noteSource(
                        "glasses_sco", recorder.sampleRate, recorder.routedDevice?.type ?: -1, "VOICE_COMMUNICATION")
                    local.aios.glass.speech.D21VoiceCapture.acceptVerifiedGlassesPcm(pcm, readCompletedMonotonicMs, if (strictAddress != null)
                        local.aios.glass.speech.D21AudioOrigin(strictAddress, strictGeneration) else null)
                    DeviceManager.getInstance().handleSelectedBluetoothPcm(pcm, if (strictAddress != null)
                        (mapOf("audioTargetAddress" to strictAddress, "audioGeneration" to strictGeneration) + sampleTime) else sampleTime)
                    accepted++; bytes += count
                    if (accepted % 100L == 0L) publish("recording", mapOf("name" to expected.productName.toString(),
                        "address" to expected.address, "type" to expected.type, "sampleRate" to recorder.sampleRate,
                        "chunks" to accepted, "bytes" to bytes))
                }
                delay(10)
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (error: Exception) {
            val code = error.message ?: error.javaClass.simpleName
            // Unstable is not a capture failure: the next attempt uses the phone microphone.
            publish(if (code == "BLUETOOTH_SCO_UNSTABLE") "unstable" else "error",
                mapOf("error" to code, "chunks" to accepted, "bytes" to bytes))
        } finally {
            if (strictAddress != null) android.util.Log.i("AIOS_X3_AUDIO_CLOCK_WAIT_SUMMARY",
                "count=$clockWaitCount max_actual_ms=$clockWaitMaxMs total_actual_ms=$clockWaitTotalMs")
            if (strictLease != null) {
                if (x3Route === strictLease) { routeIdentityVerified = false; x3Route = null; stopStrictPlayback() }
                strictLease.close()
            }
            local.aios.glass.speech.D21VoiceCapture.cancelUtterance()
            dropMonitor?.let { runCatching { Bridge.getContext().unregisterReceiver(it) } }
            scoConnection?.close()
            scoObservation = ScoAudioObservation("unknown", "capture_closed", SystemClock.elapsedRealtime())
            aecEnabled = false
            runCatching { echoCanceler?.release() }
            runCatching { recorder?.stop() }; runCatching { recorder?.release() }
            if (ownsRoute) {
                if (Build.VERSION.SDK_INT >= 31) runCatching { audio.clearCommunicationDevice() }
                else {
                    runCatching { audio.stopBluetoothSco() }
                    if (audio.mode == AudioManager.MODE_IN_COMMUNICATION) runCatching { audio.isBluetoothScoOn = false }
                }
                if (audio.mode == AudioManager.MODE_IN_COMMUNICATION) runCatching { audio.mode = previousMode }
            }
            focus?.let { runCatching { audio.abandonAudioFocusRequest(it) } }
        }
    }
}
