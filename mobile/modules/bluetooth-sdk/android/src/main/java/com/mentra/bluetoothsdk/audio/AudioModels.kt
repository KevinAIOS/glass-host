package com.mentra.bluetoothsdk

enum class MicPreference(val value: String) {
    AUTO("auto"),
    PHONE("phone"),
    GLASSES("glasses"),
    BLUETOOTH("bluetooth"),
}

data class MicPcmEvent(
    val pcm: ByteArray,
    val sampleRate: Int,
    val bitsPerSample: Int,
    val channels: Int,
    val encoding: String,
    val voiceActivityDetectionEnabled: Boolean,
    val audioTargetAddress: String? = null,
    val audioGeneration: Long? = null,
    val captureMetadata: Map<String, Any> = emptyMap(),
) {
    constructor(values: Map<String, Any>) : this(
        captureMetadata = captureMetadataFrom(values),
        audioTargetAddress = values["audioTargetAddress"] as? String,
        audioGeneration = (values["audioGeneration"] as? Number)?.toLong(),
        pcm = values["pcm"] as? ByteArray ?: ByteArray(0),
        sampleRate = numberValue(values, "sampleRate") ?: SAMPLE_RATE,
        bitsPerSample = numberValue(values, "bitsPerSample") ?: BITS_PER_SAMPLE,
        channels = numberValue(values, "channels") ?: CHANNELS,
        encoding = stringValue(values, "encoding") ?: ENCODING,
        voiceActivityDetectionEnabled =
            boolValue(values, "voiceActivityDetectionEnabled")
                ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED,
    )

    fun toMap(): Map<String, Any> =
        mapOf(
            "type" to "mic_pcm",
            "pcm" to pcm,
            "sampleRate" to sampleRate,
            "bitsPerSample" to bitsPerSample,
            "channels" to channels,
            "encoding" to encoding,
            "voiceActivityDetectionEnabled" to voiceActivityDetectionEnabled,
        ) + (if (audioTargetAddress != null && audioGeneration != null)
            mapOf("audioTargetAddress" to audioTargetAddress, "audioGeneration" to audioGeneration) else emptyMap()) + captureMetadataFrom(captureMetadata)

    companion object {
        private val CAPTURE_STRING_KEYS = setOf("captureClock", "captureStream", "captureTimestampStatus", "captureTimestampReason")
        private val CAPTURE_NUMBER_KEYS = setOf("captureEndNativeMs", "captureFrameEnd", "captureLowerErrorMs", "captureUpperErrorMs",
            "captureTimestampCode", "captureTimestampFrame", "captureTimestampAgeMs", "captureNominalLeadMs")
        private fun captureMetadataFrom(values: Map<String, Any>): Map<String, Any> = values.filter { (key, value) ->
            (key in CAPTURE_STRING_KEYS && value is String && value.length <= 128) ||
                (key in CAPTURE_NUMBER_KEYS && value is Number && value.toDouble().isFinite())
        }
        const val SAMPLE_RATE = 16_000
        const val BITS_PER_SAMPLE = 16
        const val CHANNELS = 1
        const val ENCODING = "pcm_s16le"
    }
}

data class MicLc3Event(
    val lc3: ByteArray,
    val sampleRate: Int,
    val channels: Int,
    val encoding: String,
    val frameDurationMs: Int,
    val frameSizeBytes: Int,
    val bitrate: Int,
    val packetizedFromGlasses: Boolean,
    val voiceActivityDetectionEnabled: Boolean,
) {
    constructor(values: Map<String, Any>) : this(
        lc3 = values["lc3"] as? ByteArray ?: ByteArray(0),
        sampleRate = numberValue(values, "sampleRate") ?: SAMPLE_RATE,
        channels = numberValue(values, "channels") ?: CHANNELS,
        encoding = stringValue(values, "encoding") ?: ENCODING,
        frameDurationMs = numberValue(values, "frameDurationMs") ?: FRAME_DURATION_MS,
        frameSizeBytes = numberValue(values, "frameSizeBytes") ?: DEFAULT_FRAME_SIZE_BYTES,
        bitrate = numberValue(values, "bitrate") ?: DEFAULT_BITRATE,
        packetizedFromGlasses = boolValue(values, "packetizedFromGlasses") ?: false,
        voiceActivityDetectionEnabled =
            boolValue(values, "voiceActivityDetectionEnabled")
                ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED,
    )

    fun toMap(): Map<String, Any> =
        mapOf(
            "type" to "mic_lc3",
            "lc3" to lc3,
            "sampleRate" to sampleRate,
            "channels" to channels,
            "encoding" to encoding,
            "frameDurationMs" to frameDurationMs,
            "frameSizeBytes" to frameSizeBytes,
            "bitrate" to bitrate,
            "packetizedFromGlasses" to packetizedFromGlasses,
            "voiceActivityDetectionEnabled" to voiceActivityDetectionEnabled,
        )

    companion object {
        const val SAMPLE_RATE = 16_000
        const val CHANNELS = 1
        const val ENCODING = "lc3"
        const val FRAME_DURATION_MS = 10
        const val DEFAULT_FRAME_SIZE_BYTES = 60
        const val DEFAULT_BITRATE = DEFAULT_FRAME_SIZE_BYTES * 8 * (1000 / FRAME_DURATION_MS)
    }
}

internal data class MicHealth(
    val sequenceGapEvents: Long,
    val decodeFailures: Long,
    val lastLc3ReceivedAt: Long?,
    val lastPcmProducedAt: Long?,
) {
    fun toMap(): Map<String, Any> =
        buildMap {
            put("sequenceGapEvents", sequenceGapEvents)
            put("decodeFailures", decodeFailures)
            lastLc3ReceivedAt?.let { put("lastLc3ReceivedAt", it) }
            lastPcmProducedAt?.let { put("lastPcmProducedAt", it) }
        }
}

data class LocalTranscriptionEvent(
    val text: String,
    val isFinal: Boolean,
    val values: Map<String, Any>,
)

data class GlassesMediaVolumeGetResult(
    val level: Int?,
    val statusCode: Int?,
    val values: Map<String, Any>,
) {
    companion object {
        fun fromMap(values: Map<String, Any>): GlassesMediaVolumeGetResult =
            GlassesMediaVolumeGetResult(
                level = numberValue(values, "level"),
                statusCode = (values["statusCode"] as? Number)?.toInt(),
                values = values,
            )
    }
}

data class GlassesMediaVolumeSetResult(
    val statusCode: Int?,
    val values: Map<String, Any>,
) {
    companion object {
        fun fromMap(values: Map<String, Any>): GlassesMediaVolumeSetResult =
            GlassesMediaVolumeSetResult(
                statusCode = (values["statusCode"] as? Number)?.toInt(),
                values = values,
            )
    }
}
