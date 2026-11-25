package local.aios.glass.meta

import java.net.URI

internal data class MediaOptions(
    val kind: String, val destination: String?, val audio: Boolean,
    val width: Int, val height: Int, val fps: Int, val bitrate: Int,
    val maxDurationMs: Long, val maxBytes: Long, val token: String?
) {
    companion object {
        fun parse(value: Map<String, Any?>): MediaOptions {
            fun number(key: String, fallback: Int): Int {
                if (value[key] == null) return fallback
                val n = (value[key] as? Number)?.toDouble() ?: error("INVALID_$key")
                require(n.isFinite() && n == n.toInt().toDouble()) { "INVALID_$key" }
                return n.toInt()
            }
            val kind = value["kind"] as? String ?: "recording"
            require(kind == "recording" || kind == "stream") { "INVALID_MEDIA_KIND" }
            val destination = value["destination"] as? String
            if (kind == "stream") {
                require(!destination.isNullOrBlank() && destination.length <= 4096) { "INVALID_DESTINATION" }
                val uri = URI(destination)
                require(uri.scheme in listOf("rtmp", "rtmps", "srt", "http", "https") && !uri.host.isNullOrBlank() && uri.fragment == null) { "INVALID_DESTINATION" }
                require(uri.userInfo == null) { "USE_AUTH_TOKEN" }
                val host = uri.host.lowercase().trimEnd('.')
                require(listOf("mentra.gl", "mentra.com", "mentra.glass", "mentraglass.com", "mentraglass.cn", "mentraos.com", "mentra.cn", "augmentos.org", "augmentos.com", "posthog.com", "sentry.io", "authing.cn", "authing.com").none { host == it || host.endsWith(".$it") }) { "HOSTED_STREAMING_DISABLED" }
            }
            val width = number("width", 504); val height = number("height", 896)
            // These are the verified DAT medium frames. Do not promise unsupported
            // camera sizes or upscale pixels and label them a higher capture quality.
            require(width == 504 && height == 896) { "UNSUPPORTED_CAPTURE_SIZE:504x896" }
            val fps = number("fps", 24); require(fps in 1..24) { "UNSUPPORTED_CAPTURE_FPS" }
            val bitrate = number("bitrate", 1_500_000); require(bitrate in 128_000..4_000_000) { "INVALID_BITRATE" }
            val duration = number("maxDurationMs", 1_200_000); require(duration in 1000..3_600_000) { "INVALID_DURATION" }
            // An explicit 30-minute session at the default 1.5 Mbps needs about 338 MB.
            // Keep the normal 20-minute budget; longer opt-in sessions remain capped at 512 MiB.
            val defaultBytes = (if (duration > 1_200_000) 512 else 256) * 1024 * 1024
            val bytes = number("maxBytes", defaultBytes); require(bytes in 1024 * 1024..512 * 1024 * 1024) { "INVALID_SIZE_LIMIT" }
            val token = value["authToken"] as? String
            require(token == null || (token.length <= 4096 && !token.contains('\n') && !token.contains('\r'))) { "INVALID_AUTH_TOKEN" }
            return MediaOptions(kind, destination, value["captureAudio"] == true, width, height, fps, bitrate, duration.toLong(), bytes.toLong(), token)
        }
    }
}
