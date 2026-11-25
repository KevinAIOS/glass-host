package local.aios.glass.audio
import org.junit.Test
import org.junit.Assert.*
class PcmSampleClockTest {
 @Test fun samplePositionSurvivesReadJitterAndStartupDiscard() {
  val clock=PcmSampleClock("a")
  assertEquals("unavailable",clock.read(320,null,null,1020.0)["captureTimestampStatus"])
  assertEquals(1040.0,clock.read(320,640,1040.0,1127.0)["captureEndNativeMs"])
  for(i in 3..875) assertEquals(1000.0+i*20,clock.read(320,i*320L,1000.0+i*20,1000.0+i*20+((i%2)*7))["captureEndNativeMs"])
 }
 @Test fun missingAndFutureTimestampNeverInventSampleTime() {
  val clock=PcmSampleClock("a")
  repeat(100){assertEquals("unavailable",clock.read(320,null,null,1000.0)["captureTimestampStatus"])}
  assertEquals("unavailable",clock.read(320,32320,5000.0,4000.0)["captureTimestampStatus"])
  assertEquals(4020.0,clock.read(320,32640,4020.0,4030.0)["captureEndNativeMs"])
 }
 @Test fun driftWidensBoundsWithoutMovingNominalSampleClockAndFutureFailsClosed() {
  val c=PcmSampleClock("a");c.read(320,320,1000.0,1001.0)
  val slow=c.read(320,640,1021.0,1022.0)
  assertEquals(1020.0,slow["captureEndNativeMs"]);assertEquals(1.0,slow["captureUpperErrorMs"])
  val fast=c.read(320,960,1039.0,1041.0)
  assertEquals(1040.0,fast["captureEndNativeMs"]);assertEquals(-1.0,fast["captureLowerErrorMs"])
  assertEquals("unavailable",c.read(320,1280,1058.0,1059.0)["captureTimestampStatus"])
 }
 @Test fun staleTimestampDoesNotPretendInfiniteAccuracy() {
  val c=PcmSampleClock("a");c.read(320,320,1000.0,1001.0)
  assertEquals("unavailable",c.read(320,null,null,4000.0)["captureTimestampStatus"])
 }
 @Test fun diagnosticsDistinguishCallFailureInvalidFutureAndStaleWithoutPcm() {
  val c=PcmSampleClock("a")
  val failed=c.read(320,null,null,1000.0,-3)
  assertEquals(-3,failed["captureTimestampCode"]);assertEquals("timestamp_call_failed",failed["captureTimestampReason"])
  assertFalse(failed.containsKey("pcm"))
  assertEquals("timestamp_fields_invalid",c.read(320,0,0.0,1020.0,0)["captureTimestampReason"])
  val future=c.read(320,960,2000.0,1040.0,0)
  assertEquals("initial_sample_end_future",future["captureTimestampReason"]);assertEquals(960.0,future["captureNominalLeadMs"])
  val fresh=c.read(320,1280,1060.0,1061.0,0)
  assertEquals("ready",fresh["captureTimestampReason"])
  assertEquals("timestamp_stale",c.read(320,null,null,4000.0,-3)["captureTimestampReason"])
 }
 @Test fun realRecorderRestartHasIndependentFramePosition() {
  val old=PcmSampleClock("old");old.read(320,320,1000.0,1001.0)
  val fresh=PcmSampleClock("new").read(320,320,2000.0,2001.0)
  assertEquals("new",fresh["captureStream"]);assertEquals(320L,fresh["captureFrameEnd"])
 }
 @Test fun x3SmallFutureWaitRecertifiesWithoutCountingOrReanchoring() {
  val c=PcmSampleClock("x3");c.read(320,320,1000.0,1001.0)
  val first=c.read(320,640,1018.0,1018.75)
  assertEquals("unavailable",first["captureTimestampStatus"])
  assertEquals(2L,x3SampleClockWaitMillis(first))
  val checked=c.certify(640,1018.0,1020.75,0)
  assertEquals(640L,checked["captureFrameEnd"])
  assertEquals(1020.0,checked["captureEndNativeMs"])
  assertEquals(-2.0,checked["captureLowerErrorMs"])
  assertEquals(0.0,checked["captureUpperErrorMs"])
  assertEquals("unavailable",c.certify(640,1018.0,1019.0,0)["captureTimestampStatus"])
  assertEquals("timestamp_stale",c.certify(640,1018.0,5000.0,0)["captureTimestampReason"])
 }
 @Test fun x3RecertificationStillRejectsExcessiveDrift() {
  val c=PcmSampleClock("x3");c.read(320,320,1000.0,1001.0)
  val first=c.read(320,640,400.0,1019.0)
  assertEquals(1L,x3SampleClockWaitMillis(first))
  assertEquals("sample_clock_drift_excess",c.certify(640,400.0,1021.0,0)["captureTimestampReason"])
  assertEquals("unavailable",c.certify(640,400.0,1021.0,0)["captureTimestampStatus"])
 }
 @Test fun x3WaitBudgetNeverAcceptsOtherClockFailuresOrUnboundedLead() {
  for(lead in listOf(0.17,1.25,2.52,5.0)) assertEquals(kotlin.math.ceil(lead).toLong(),x3SampleClockWaitMillis(mapOf("captureTimestampReason" to "sample_end_future","captureNominalLeadMs" to lead)))
  for(lead in listOf(-1.0,0.0,5.01,Double.NaN,Double.POSITIVE_INFINITY)) assertNull(x3SampleClockWaitMillis(mapOf("captureTimestampReason" to "sample_end_future","captureNominalLeadMs" to lead)))
  for(reason in listOf("initial_sample_end_future","timestamp_stale","sample_clock_drift_excess","timestamp_call_failed")) assertNull(x3SampleClockWaitMillis(mapOf("captureTimestampReason" to reason,"captureNominalLeadMs" to 1.0)))
 }
 @Test fun x3NineHundredFiftyPacketsKeepTheOriginalSampleTimeline() {
  val c=PcmSampleClock("x3");c.read(320,320,1000.0,1001.0)
  for(i in 2..950) {
   val end=1000.0+(i-1)*20
   val first=c.read(320,i*320L,end-2.0,end-1.25)
   val wait=x3SampleClockWaitMillis(first)!!
   val checked=c.certify(i*320L,end-2.0,end-1.25+wait,0)
   assertEquals("ready",checked["captureTimestampStatus"])
   assertEquals(i*320L,checked["captureFrameEnd"])
   assertEquals(end,checked["captureEndNativeMs"])
   assertEquals(-2.0,checked["captureLowerErrorMs"])
  }
 }
}
