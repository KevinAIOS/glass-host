package local.aios.glass.audio

import org.junit.Assert.*
import org.junit.Test

class AudioRouteIdentityTest {
    private val meta = AudioRouteIdentity("RB Meta", "AA:01", 7)
    private val phone = AudioRouteIdentity("Phone", "", 15)
    private val rayneo = AudioRouteIdentity("RayNeo", "BB:02", 7)
    @Test fun selectsMetaAlongsideAnotherGlassesAndPhone() {
        assertEquals(meta, AudioRouteIdentity.select(listOf(phone, rayneo, meta), "RB Meta", 7))
    }
    @Test fun absenceNeverFallsBackToOtherGlassesOrPhone() {
        assertThrows(IllegalStateException::class.java) { AudioRouteIdentity.select(listOf(phone, rayneo), "RB Meta", 7) }
        assertThrows(IllegalStateException::class.java) { AudioRouteIdentity.select(listOf(meta), null, 7) }
    }
    @Test fun ambiguousNamesAndMissingAddressesAreRejected() {
        assertThrows(IllegalStateException::class.java) { AudioRouteIdentity.select(listOf(meta, meta.copy(address="AA:02")), "RB Meta", 7) }
        assertThrows(IllegalStateException::class.java) { AudioRouteIdentity.select(listOf(meta.copy(address="")), "RB Meta", 7) }
    }
    @Test fun verifiesActualAddressAndDirectionSpecificType() {
        assertTrue(meta.matches(meta))
        assertFalse(meta.matches(null))
        assertFalse(meta.matches(phone))
        assertFalse(meta.matches(rayneo))
        assertFalse(meta.matches(meta.copy(address="AA:02")))
        assertFalse(meta.matches(meta.copy(type=8)))
    }
    @Test fun optionalSampleOutputReturnsNullWithoutTheRequestedBluetoothTransport() {
        val disconnectedOutputs = listOf(
            AudioRouteIdentity("NX888J", "", 1), AudioRouteIdentity("NX888J", "", 2),
            AudioRouteIdentity("NX888J", "", 18), AudioRouteIdentity("NX888J", "", 14))
        assertNull(AudioRouteIdentity.selectOptionalOutput(disconnectedOutputs, "RB Meta", 7))
        assertNull(AudioRouteIdentity.selectOptionalOutput(listOf(meta.copy(type=8)), "RB Meta", 7))
        assertThrows(IllegalStateException::class.java) { AudioRouteIdentity.selectOutput(disconnectedOutputs, "RB Meta", 7) }
    }
    @Test fun optionalSampleOutputKeepsTheExistingNamedAndOnlyUnnamedOutput() {
        assertEquals(meta, AudioRouteIdentity.selectOptionalOutput(listOf(rayneo, meta), "RB Meta", 7))
        val unnamed = AudioRouteIdentity("NX888J", "00:00:00:00:00:00", 7)
        assertEquals(unnamed, AudioRouteIdentity.selectOptionalOutput(listOf(phone, unnamed), "RB Meta", 7))
    }
    @Test fun optionalSampleOutputStillRejectsAmbiguousDevicesAndMissingSelection() {
        assertThrows(IllegalStateException::class.java) {
            AudioRouteIdentity.selectOptionalOutput(listOf(meta, meta.copy(address="AA:02")), "RB Meta", 7)
        }
        assertThrows(IllegalStateException::class.java) {
            AudioRouteIdentity.selectOptionalOutput(listOf(meta, rayneo), "another glasses", 7)
        }
        assertThrows(IllegalStateException::class.java) {
            AudioRouteIdentity.selectOptionalOutput(listOf(meta), null, 7)
        }
    }
    @Test fun callChannelIsChosenFromCommunicationDevicesBeforeTheMicrophoneExists() {
        // HFP connected but not active: the SCO device is among the call targets, not yet among the inputs.
        val a2dp = AudioRouteIdentity("RB Meta", "AA:01", 8)
        val speaker = AudioRouteIdentity("Phone", "", 2)
        val earpiece = AudioRouteIdentity("Phone", "", 1)
        val comm = listOf(earpiece, speaker, meta)
        assertEquals(meta, AudioRouteIdentity.selectInput(comm, listOf(speaker, a2dp), "RB Meta"))
        // never the phone: without the glasses' SCO device there is no call target
        assertThrows(IllegalStateException::class.java) {
            AudioRouteIdentity.selectInput(listOf(earpiece, speaker), listOf(speaker, a2dp), "RB Meta") }
        // the ROM that names the SCO device after the phone: accepted only when it is the only SCO and the glasses are present
        val unnamed = AudioRouteIdentity("NX888J", "AA:01", 7)
        assertEquals(unnamed, AudioRouteIdentity.selectInput(listOf(earpiece, unnamed), listOf(a2dp), "RB Meta"))
        assertThrows(IllegalStateException::class.java) {
            AudioRouteIdentity.selectInput(listOf(earpiece, unnamed), listOf(speaker), "RB Meta") }
    }
}
