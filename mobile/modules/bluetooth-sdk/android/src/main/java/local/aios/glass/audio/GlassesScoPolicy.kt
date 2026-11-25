package local.aios.glass.audio

/** Which input the resident voice uses right now. */
internal enum class CaptureRoute(val label: String) {
    GLASSES_SCO("glasses_sco"),
    PHONE_MIC_FALLBACK("phone_mic_fallback"),
}

internal data class RouteDecision(val route: CaptureRoute, val reason: String)

/**
 * Meta glasses refuse call audio while they are off the head (seen as the
 * glasses ending SCO with HCI_ERR_PEER_USER every ~0.4 s, which Android keeps
 * re-establishing). Pure logic: the caller supplies the clock.
 *
 * - Disconnects are counted only on a connected -> disconnected edge, so the
 *   two broadcasts that report the same drop count once.
 * - [threshold] drops inside [windowMs] mark the link unstable and start a
 *   [cooldownMs] cooldown during which glasses SCO is not attempted.
 * - The DAT wear signal is used only when explicit: DOFFED or hinge CLOSED
 *   means "do not ask for SCO"; a fresh DONNED clears the cooldown.
 * - Up to [handshakeGraceDrops] drops within [handshakeGraceMs] of a new attempt are the
 *   link being set up (the glasses often bounce SCO once or twice while HFP settles after
 *   a reconnect) and do not count toward the cooldown. A link that keeps flapping still
 *   trips it, only [handshakeGraceDrops] drops later.
 */
internal class GlassesScoPolicy(
    private val windowMs: Long = 10_000,
    private val threshold: Int = 3,
    private val cooldownMs: Long = 30_000,
    private val handshakeGraceMs: Long = HANDSHAKE_GRACE_MS,
    private val handshakeGraceDrops: Int = HANDSHAKE_GRACE_DROPS,
) {
    private val drops = ArrayDeque<Long>()
    private var connected = false
    private var cooldownUntil = Long.MIN_VALUE
    private var attemptAt = Long.MIN_VALUE
    private var graceDropsUsed = 0
    var donState = "unknown"
        private set
    var hingeState = "unknown"
        private set
    /** The reason of the latest unstable/cooldown/wear verdict, for logs. */
    var lastVerdict = "none"
        private set
    var totalDrops = 0L
        private set
    /** Drops forgiven as part of an attempt's handshake (diagnostics). */
    var handshakeDrops = 0L
        private set

    @Synchronized fun scoConnected() { connected = true }

    /** Returns true when this drop makes the link unstable (cooldown starts now). */
    @Synchronized fun scoDisconnected(now: Long): Boolean {
        if (!connected) return false
        connected = false
        totalDrops++
        if (attemptAt != Long.MIN_VALUE && now - attemptAt in 0 until handshakeGraceMs &&
            graceDropsUsed < handshakeGraceDrops) {
            graceDropsUsed++; handshakeDrops++
            return false
        }
        drops.addLast(now)
        while (drops.isNotEmpty() && now - drops.first() > windowMs) drops.removeFirst()
        if (drops.size < threshold || inCooldown(now)) return false
        cooldownUntil = now + cooldownMs
        lastVerdict = "sco_dropped_${drops.size}x_in_${windowMs / 1000}s"
        drops.clear()
        return true
    }

    /** A new SCO attempt starts from a disconnected link; earlier drops still count in the window. */
    @Synchronized fun attemptStarted(now: Long) { connected = false; attemptAt = now; graceDropsUsed = 0 }

    @Synchronized fun unstable(now: Long): Boolean = inCooldown(now)

    @Synchronized fun dropsInWindow(now: Long): Int = drops.count { now - it <= windowMs }

    @Synchronized fun cooldownRemainingMs(now: Long): Long = if (inCooldown(now)) cooldownUntil - now else 0L

    /** Returns true when the route choice may have changed (the caller restarts capture). */
    @Synchronized fun wear(don: String, hinge: String): Boolean {
        val wasDonned = donState == "donned"
        val before = notWorn()
        donState = don; hingeState = hinge
        if (don == "donned" && !wasDonned && cooldownUntil != Long.MIN_VALUE) {
            cooldownUntil = Long.MIN_VALUE
            drops.clear()
            lastVerdict = "donned_cleared_cooldown"
            return true
        }
        return before != notWorn()
    }

    @Synchronized fun decide(now: Long): RouteDecision = when {
        notWorn() -> RouteDecision(CaptureRoute.PHONE_MIC_FALLBACK,
            if (donState == "doffed") "glasses_doffed" else "glasses_hinge_closed")
        inCooldown(now) -> RouteDecision(CaptureRoute.PHONE_MIC_FALLBACK, "sco_unstable_cooldown")
        else -> RouteDecision(CaptureRoute.GLASSES_SCO, "default")
    }

    /**
     * Whether a wear change should end the capture running on [current]. A working glasses
     * link is not torn down on "doffed" alone: the don sensor reports doffed while worn at
     * times, and the restart drops the start of the next sentence (its wake word). Off the
     * head, the glasses end SCO themselves and the next attempt picks the phone mic.
     * Hinge closed still ends it at once.
     */
    @Synchronized fun leaves(current: CaptureRoute?, now: Long): Boolean {
        val decision = decide(now)
        if (current == null || current == decision.route) return false
        return !(current == CaptureRoute.GLASSES_SCO && decision.reason == "glasses_doffed")
    }

    private fun notWorn() = donState == "doffed" || hingeState == "closed"
    private fun inCooldown(now: Long) = cooldownUntil != Long.MIN_VALUE && now < cooldownUntil

    companion object {
        /** The glasses' HFP/SCO handshake after (re)connect; see the class comment. */
        const val HANDSHAKE_GRACE_MS = 2_000L
        const val HANDSHAKE_GRACE_DROPS = 2
        /** DAT DonState/HingeState names (any case) to the values above; anything else is "unknown". */
        fun normalizeDon(value: String?): String = when (value?.trim()?.lowercase()) {
            "donned" -> "donned"; "doffed" -> "doffed"; else -> "unknown"
        }
        fun normalizeHinge(value: String?): String = when (value?.trim()?.lowercase()) {
            "open" -> "open"; "closed" -> "closed"; else -> "unknown"
        }
    }
}
