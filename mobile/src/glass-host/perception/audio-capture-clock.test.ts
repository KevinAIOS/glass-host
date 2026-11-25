import {test,expect} from "bun:test"
import {AudioCaptureClock} from "./audio-capture-clock"
const event=(end:number,frame:number,stream="native-a")=>({captureClock:"audio_record_monotonic",captureStream:stream,captureTimestampStatus:"ready",captureFrameEnd:frame,captureEndNativeMs:end})
test("delayed and burst JS callbacks map native sample positions, not callback receipt",()=>{
 let js=1127,native=10127;const errors:string[]=[]
 const c=new AudioCaptureClock(()=>js,()=>native,e=>errors.push(e))
 const first=c.map(event(10020,320),640)!;expect(first.endMs).toBe(1020)
 for(let i=2;i<=7;i++){js=1140;native=10140;const value=c.map(event(10000+i*20,i*320),640)!;expect(value.endMs).toBe(1000+i*20);expect(value.endMs).toBeLessThanOrEqual(js)}
 expect(errors).toEqual([])
})
test("35 packets of minor delivery jitter remain same capture stream and exact sample duration",()=>{
 let js=1000,native=10000;const c=new AudioCaptureClock(()=>js,()=>native,()=>{})
 let previous:number|undefined
 for(let i=1;i<=35;i++){js=1000+i*500+(i%2);native=10000+i*500+(i%2);const v=c.map(event(10000+i*500,i*8000),16000)!;if(previous!==undefined)expect(v.endMs-previous).toBe(500);previous=v.endMs;expect(v.metadata.stream).toBe("native-a")}
})
test("physical restart recalibrates, actual sample gap is explicit, reset releases state",()=>{
 let js=1000;const errors:string[]=[];const c=new AudioCaptureClock(()=>js,()=>js+9000,e=>errors.push(e))
 expect(c.map(event(10000,320),640)).not.toBeNull();js+=20
 expect(c.map(event(10020,320,"native-b"),640)).not.toBeNull()
 expect(c.map(event(10060,960,"native-b"),640)).toBeNull();expect(errors).toEqual(["AUDIO_CAPTURE_SAMPLE_GAP"])
 c.reset();expect(c.map(event(10020,320,"native-b"),640)).not.toBeNull()
})
test("missing native timestamp emits bounded explicit failure then recovers, never uses JS as capture",()=>{
 let js=1000;const errors:string[]=[];const c=new AudioCaptureClock(()=>js,()=>js+9000,e=>errors.push(e))
 for(let i=0;i<1000;i++){js=1000+i*20;expect(c.map({},640)).toBeNull()}
 expect(errors).toEqual(["AUDIO_CAPTURE_TIMESTAMP_UNAVAILABLE"])
 expect(c.map(event(js+9000,320),640)).not.toBeNull()
})
test("mapping delay is retained as interval and invalid slow calibration is rejected",()=>{
 let js=1000;const c=new AudioCaptureClock(()=>js,()=>{js+=20;return 10000},()=>{})
 const v=c.map(event(9900,320),640)!;expect(v.endMs).toBe(900);expect(v.metadata.uncertaintyMs).toBe(21.0625)
 const slow=new AudioCaptureClock(()=>js,()=>{js+=101;return 10000},()=>{});expect(slow.map(event(9900,320),640)).toBeNull()
})

test("measured native drift expands both sides without reanchoring, future nominal samples fail explicitly",()=>{
 let js=1000;const errors:string[]=[];const c=new AudioCaptureClock(()=>js,()=>js+9000,e=>errors.push(e))
 expect(c.map(event(10000,320),640)!.endMs).toBe(1000)
 js=1020;const next=c.map({...event(10020,640),captureLowerErrorMs:-2,captureUpperErrorMs:3},640)!
 expect(next.endMs).toBe(1020);expect(next.metadata.lowerErrorMs).toBe(-2);expect(next.metadata.uncertaintyMs).toBe(4.0625)
 for(let i=0;i<110;i++){js=1040+i*20;expect(c.map(event(js+9001,960+i*320),640)).toBeNull()}
 expect(errors).toEqual(["AUDIO_CAPTURE_SAMPLE_GAP","AUDIO_CAPTURE_TIMESTAMP_UNAVAILABLE"])
})
test("periodic clock calibration grows bounds without moving continuous end",()=>{
 let js=1000,offset=9000;const c=new AudioCaptureClock(()=>js,()=>js+offset,()=>{})
 expect(c.map(event(10000,320),640)!.endMs).toBe(1000)
 js=31020;offset=9001
 const v=c.map(event(40020,640),640)!
 expect(v.endMs).toBe(31020);expect(v.metadata.lowerErrorMs).toBe(-1)
})

test("clock diagnostics retain only finite native metadata, throttle repeated and rapidly changing reasons",()=>{
 let js=0;const logs:any[]=[];const c=new AudioCaptureClock(()=>js,()=>0,()=>{},d=>logs.push(d))
 const failed={captureTimestampCode:-3,captureTimestampReason:"timestamp_call_failed",captureFrameEnd:320,captureTimestampAgeMs:Infinity,pcm:"private",captureStream:"private-stream"}
 for(let i=0;i<1000;i++){js=i*20;c.map(failed,640)}
 expect(logs).toHaveLength(1);expect(logs[0]).toEqual({reason:"native_metadata_unavailable",native_reason:"timestamp_call_failed",native_status:"missing",native_clock_present:0,captureTimestampCode:-3,captureFrameEnd:320})
 js=30000;c.map(failed,640);expect(logs).toHaveLength(2)
 js=30010;c.map({...failed,captureTimestampCode:-10000},640);expect(logs).toHaveLength(2)
 js=31000;c.map({...failed,captureTimestampCode:-10000},640);expect(logs).toHaveLength(3)
 expect(JSON.stringify(logs)).not.toContain("private")
})
test("mapping failure is distinguished from native readiness",()=>{
 let js=1000;const logs:any[]=[];const c=new AudioCaptureClock(()=>js,()=>{throw Error("secret")},()=>{},d=>logs.push(d))
 c.map(event(10000,320),640);expect(logs[0].reason).toBe("native_clock_read_failed");expect(JSON.stringify(logs)).not.toContain("secret")
})
