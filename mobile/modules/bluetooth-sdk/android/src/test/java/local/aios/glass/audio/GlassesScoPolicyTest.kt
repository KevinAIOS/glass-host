package local.aios.glass.audio

import org.junit.Assert.*
import org.junit.Test

class GlassesScoPolicyTest {
    private fun flap(policy: GlassesScoPolicy, at: Long): Boolean { policy.scoConnected(); return policy.scoDisconnected(at) }

    @Test fun threeDropsInTenSecondsStartThirtySecondCooldown() {
        val p = GlassesScoPolicy()
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(0).route)
        assertFalse(flap(p, 1_000)); assertFalse(flap(p, 1_400))
        assertTrue(flap(p, 1_800))
        assertTrue(p.unstable(1_800))
        assertEquals(RouteDecision(CaptureRoute.PHONE_MIC_FALLBACK, "sco_unstable_cooldown"), p.decide(2_000))
        assertEquals(30_000L - 200, p.cooldownRemainingMs(2_000))
        assertEquals("sco_dropped_3x_in_10s", p.lastVerdict)
        // Cooldown over: glasses SCO is tried once more.
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(1_800 + 30_000).route)
        assertEquals(0L, p.cooldownRemainingMs(1_800 + 30_000))
    }

    @Test fun dropsSpreadBeyondTheWindowDoNotTrip() {
        val p = GlassesScoPolicy()
        assertFalse(flap(p, 0)); assertFalse(flap(p, 6_000)); assertFalse(flap(p, 12_000)); assertFalse(flap(p, 18_000))
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(18_000).route)
        assertEquals(2, p.dropsInWindow(18_000))
    }

    @Test fun duplicateDisconnectReportsCountOnce() {
        val p = GlassesScoPolicy()
        p.scoConnected()
        assertFalse(p.scoDisconnected(100)); assertFalse(p.scoDisconnected(101)); assertFalse(p.scoDisconnected(102))
        assertEquals(1L, p.totalDrops)
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(200).route)
    }

    @Test fun disconnectWithoutConnectDoesNotCount() {
        val p = GlassesScoPolicy()
        repeat(5) { assertFalse(p.scoDisconnected(it.toLong())) }
        assertEquals(0L, p.totalDrops)
    }

    @Test fun newAttemptForgetsStaleConnectedState() {
        val p = GlassesScoPolicy()
        p.scoConnected(); p.attemptStarted(0)
        assertFalse(p.scoDisconnected(10))
        assertEquals(0L, p.totalDrops)
    }

    @Test fun handshakeDropsRightAfterAnAttemptDoNotStartCooldown() {
        val p = GlassesScoPolicy()
        p.attemptStarted(10_000)
        // HFP settling after a reconnect: two quick bounces, then the link holds.
        assertFalse(flap(p, 10_300)); assertFalse(flap(p, 10_700))
        assertEquals(2L, p.handshakeDrops)
        assertEquals(0, p.dropsInWindow(10_700))
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(10_800).route)
        // A third drop inside the grace period counts normally.
        assertFalse(flap(p, 11_000))
        assertEquals(1, p.dropsInWindow(11_000))
    }

    @Test fun aLinkThatKeepsFlappingStillTripsAfterTheGrace() {
        val p = GlassesScoPolicy()
        p.attemptStarted(0)
        // Off the head the glasses end SCO about every 0.4 s.
        val verdicts = (1..6).map { flap(p, it * 400L) }
        assertEquals(listOf(false, false, false, false, true, false), verdicts)
        assertEquals(CaptureRoute.PHONE_MIC_FALLBACK, p.decide(2_100).route)
    }

    @Test fun graceIsPerAttemptAndOnlyAtItsStart() {
        val p = GlassesScoPolicy()
        p.attemptStarted(0)
        assertFalse(flap(p, 5_000)); assertFalse(flap(p, 5_400)) // long after the attempt: counted
        assertEquals(2, p.dropsInWindow(5_400))
        assertEquals(0L, p.handshakeDrops)
        p.attemptStarted(6_000)
        assertFalse(flap(p, 6_100)) // new attempt's handshake: forgiven
        assertEquals(2, p.dropsInWindow(6_100))
        assertEquals(1L, p.handshakeDrops)
    }

    @Test fun doffedOrClosedPicksPhoneMicWithoutAskingForSco() {
        val p = GlassesScoPolicy()
        assertTrue(p.wear("doffed", "open"))
        assertEquals(RouteDecision(CaptureRoute.PHONE_MIC_FALLBACK, "glasses_doffed"), p.decide(0))
        assertFalse(p.wear("unknown", "closed")) // still not worn: no restart needed
        assertEquals(RouteDecision(CaptureRoute.PHONE_MIC_FALLBACK, "glasses_hinge_closed"), p.decide(0))
        assertTrue(p.wear("unknown", "unknown"))
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(0).route)
        assertFalse(p.wear("unknown", "unknown"))
    }

    @Test fun donningClearsCooldownOnce() {
        val p = GlassesScoPolicy()
        flap(p, 0); flap(p, 100); assertTrue(flap(p, 200))
        assertEquals(CaptureRoute.PHONE_MIC_FALLBACK, p.decide(300).route)
        assertTrue(p.wear("donned", "open"))
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(300).route)
        assertEquals("donned_cleared_cooldown", p.lastVerdict)
        // Still donned but the link flaps again: cooldown applies; a repeated "donned" does not clear it.
        flap(p, 1_000); flap(p, 1_100); assertTrue(flap(p, 1_200))
        assertFalse(p.wear("donned", "open"))
        assertEquals(CaptureRoute.PHONE_MIC_FALLBACK, p.decide(1_300).route)
    }

    @Test fun unknownWearSignalKeepsFlapDetectionOnly() {
        val p = GlassesScoPolicy()
        assertFalse(p.wear("unknown", "unknown"))
        assertEquals(CaptureRoute.GLASSES_SCO, p.decide(0).route)
    }

    @Test fun normalizesDatEnumNames() {
        assertEquals("donned", GlassesScoPolicy.normalizeDon("DONNED"))
        assertEquals("doffed", GlassesScoPolicy.normalizeDon("doffed"))
        assertEquals("unknown", GlassesScoPolicy.normalizeDon(null))
        assertEquals("closed", GlassesScoPolicy.normalizeHinge("CLOSED"))
        assertEquals("unknown", GlassesScoPolicy.normalizeHinge("ajar"))
    }

    @Test fun doffedKeepsAWorkingScoLinkButClosedHingeEndsIt() {
        val p = GlassesScoPolicy()
        assertTrue(p.wear("doffed", "open"))
        assertFalse(p.leaves(CaptureRoute.GLASSES_SCO, 0))
        assertFalse(p.leaves(CaptureRoute.PHONE_MIC_FALLBACK, 0))
        assertTrue(p.wear("donned", "open"))
        assertTrue(p.leaves(CaptureRoute.PHONE_MIC_FALLBACK, 0))
        assertTrue(p.wear("unknown", "closed"))
        assertTrue(p.leaves(CaptureRoute.GLASSES_SCO, 0))
        assertFalse(p.leaves(null, 0))
    }
}
