package com.mentra.bluetoothsdk
import org.junit.Test
import org.junit.Assert.*
import local.aios.glass.audio.PcmSampleClock
class MicPcmCaptureMetadataTest {
 @Test fun actualSampleClockMapSurvivesTypedSdkRoundtripAndPreservesX3AndPcm() {
  val bytes=byteArrayOf(0,-128,127,-1)
  val timing=PcmSampleClock("real-recorder").read(320,320,1000.0,1001.0,0)
  val source=timing+mapOf("pcm" to bytes,"audioTargetAddress" to "AA:BB", "audioGeneration" to 7L)
  val out=MicPcmEvent(source).toMap()
  for((key,value) in timing) assertEquals(key,value,out[key])
  assertArrayEquals(bytes,out["pcm"] as ByteArray)
  assertEquals("AA:BB",out["audioTargetAddress"]);assertEquals(7L,out["audioGeneration"])
  assertEquals(16000,out["sampleRate"])
 }
 @Test fun failureDiagnosticsSurviveButArbitraryExtraFieldsDoNot() {
  val timing=PcmSampleClock("recorder").read(320,null,null,1000.0,-3)
  val out=MicPcmEvent(timing+mapOf("pcm" to byteArrayOf(0,1),"secret" to "private")).toMap()
  for((key,value) in timing) assertEquals(key,value,out[key])
  assertFalse(out.containsKey("secret"));assertEquals(-3,out["captureTimestampCode"])
 }
 @Test fun legacyPcmRemainsValidWithoutInventedClockAndNonfiniteValuesAreRemoved() {
  val out=MicPcmEvent(mapOf("pcm" to byteArrayOf(1,2))).toMap()
  assertFalse(out.containsKey("captureClock"));assertFalse(out.containsKey("captureEndNativeMs"))
  val bad=MicPcmEvent(mapOf("pcm" to byteArrayOf(1,2),"captureEndNativeMs" to Double.NaN,"captureClock" to 123)).toMap()
  assertFalse(bad.containsKey("captureClock"));assertFalse(bad.containsKey("captureEndNativeMs"))
 }
}
