/** Maps a native sample clock once per physical recorder, with explicit bounds.
 * No PCM queues, timers, or recording ownership. Delayed JS delivery is not capture time.
 */
export type AudioCaptureMetadata = {stream: string; uncertaintyMs: number; lowerErrorMs?: number; basis: "audio_record_sample_position"}
type CaptureEvent = {captureClock?: string;captureStream?: string;captureTimestampStatus?: string;captureFrameEnd?: number;captureEndNativeMs?: number;captureLowerErrorMs?:number;captureUpperErrorMs?:number;captureTimestampCode?:number;captureTimestampReason?:string;captureTimestampFrame?:number;captureTimestampAgeMs?:number;captureNominalLeadMs?:number}
const nativeReasons = new Set(["timestamp_call_failed","timestamp_fields_invalid","initial_sample_end_future","anchor_missing","sample_end_future","timestamp_stale","sample_clock_drift_excess","ready"])
export class AudioCaptureClock {
  private stream: string | null = null
  private offset = 0
  private uncertainty = 0
  private offsetLowerError = 0
  private calibratedAt = 0
  private previousFrame: number | null = null
  private previousObservedFrame: number | null = null
  private previousObservedReady = false
  private missingSince: number | null = null
  private reported = false
  private lastDiagnosticAt = -Infinity
  private lastDiagnosticReason = ""
  constructor(private now: () => number, private nativeNow: () => number, private failed: (code: string) => void, private diagnostic: (detail:Record<string,string|number>)=>void = ()=>{}) {}
  reset() {this.stream=null;this.previousFrame=null;this.previousObservedFrame=null;this.previousObservedReady=false;this.missingSince=null;this.reported=false}
  private report(reason:string,event:CaptureEvent,extra:Record<string,number>={}) {
    const now=this.now(), nativeReason=nativeReasons.has(event.captureTimestampReason??"") ? event.captureTimestampReason! : "not_available"
    const key=reason+":"+nativeReason+":"+event.captureTimestampCode
    if(now-this.lastDiagnosticAt<1000 || (key===this.lastDiagnosticReason && now-this.lastDiagnosticAt<30000))return
    this.lastDiagnosticAt=now;this.lastDiagnosticReason=key
    const detail:Record<string,string|number>={reason,native_reason:nativeReason,native_status:event.captureTimestampStatus==="ready"?"ready":event.captureTimestampStatus==="unavailable"?"unavailable":"missing",native_clock_present:event.captureClock==="audio_record_monotonic"?1:0}
    for(const name of ["captureTimestampCode","captureFrameEnd","captureTimestampFrame","captureTimestampAgeMs","captureNominalLeadMs"] as const){const value=event[name];if(typeof value==="number"&&Number.isFinite(value))detail[name]=value}
    for(const [name,value] of Object.entries(extra))if(Number.isFinite(value))detail[name]=value
    this.diagnostic(detail)
  }
  private missing(reason:string,event:CaptureEvent,extra:Record<string,number>={}) {
    this.report(reason,event,extra)
    const now=this.now();this.missingSince??=now
    if(!this.reported && now-this.missingSince>=2000){this.reported=true;this.failed("AUDIO_CAPTURE_TIMESTAMP_UNAVAILABLE")}
    return null
  }
  map(event: CaptureEvent, bytes: number): {endMs:number;metadata:AudioCaptureMetadata}|null {
    const observedFrame=this.previousObservedFrame, observedReady=this.previousObservedReady
    this.previousObservedFrame=typeof event.captureFrameEnd==="number"?event.captureFrameEnd:null
    this.previousObservedReady=event.captureTimestampStatus==="ready"
    const stream=event.captureStream, frame=event.captureFrameEnd, nativeEnd=event.captureEndNativeMs
    if(event.captureClock!=="audio_record_monotonic"||!stream||event.captureTimestampStatus!=="ready"||
      typeof frame!=="number"||!Number.isSafeInteger(frame)||frame<0||typeof nativeEnd!=="number"||!Number.isFinite(nativeEnd)||nativeEnd<0||bytes<=0||bytes%2) return this.missing("native_metadata_unavailable",event)
    const replacing=this.stream!==stream
    if(replacing || this.now()-this.calibratedAt>=30000){
      const before=this.now();let native:number
      try {native=this.nativeNow()}catch{return this.missing("native_clock_read_failed",event)}
      const after=this.now()
      if(!Number.isFinite(native)||native<0||after<before||after-before>100) return this.missing("native_clock_mapping_invalid",event,{mapping_ms:after-before})
      if(replacing){this.stream=stream;this.offset=before-native;this.offsetLowerError=0;this.uncertainty=0;this.previousFrame=null}
      // Refresh error bounds, never shift the ongoing sample timeline.
      this.offsetLowerError=Math.min(this.offsetLowerError,before-native-this.offset)
      this.uncertainty=Math.max(this.uncertainty,after-native-this.offset+1+1/16)
      this.calibratedAt=after
    }
    if(this.previousFrame!==null && frame!==this.previousFrame+bytes/2){
      this.report("sample_position_gap",event,{previous_frame:this.previousFrame, previous_observed_frame:observedFrame??-1, previous_observed_ready:observedReady?1:0, event_bytes:bytes});this.reset();this.failed("AUDIO_CAPTURE_SAMPLE_GAP");return null
    }
    const endMs=Math.floor(nativeEnd!+this.offset)
    if(endMs<0||endMs>this.now())return this.missing("mapped_sample_end_invalid",event,{mapped_lead_ms:endMs-this.now()})
    const lower=event.captureLowerErrorMs??0, upper=event.captureUpperErrorMs??0
    if(!Number.isFinite(lower)||!Number.isFinite(upper)||lower>0||upper<0||upper-lower>500||this.uncertainty+upper-lower-this.offsetLowerError>1000)return this.missing("mapping_interval_invalid",event)
    this.previousFrame=frame!;this.missingSince=null;this.reported=false
    this.report("ready",event,{mapped_lead_ms:endMs-this.now()})
    return {endMs,metadata:{stream,uncertaintyMs:this.uncertainty+upper,lowerErrorMs:lower+this.offsetLowerError,basis:"audio_record_sample_position"}}
  }
}
