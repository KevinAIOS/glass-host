import {RealtimeAudioController, validateAudioInput} from "./realtime-audio"
import {sha256Bytes, sha256Hex} from "../code/sha256"
import type {Subscriber} from "./bus"
import {Buffer} from "buffer"

const flush = async () => {for (let i=0;i<40;i++) await Promise.resolve()}
const deferred = () => {let resolve!: (v: unknown)=>void;const promise=new Promise(r=>{resolve=r});return {resolve,promise}}
function fixture() {
 let now=1000, allowed=true, account="user"
 const subscribers=new Map<string,Subscriber>(), requests: Array<{body:any;signal:AbortSignal}>=[], logs:any[]=[]
 let respond:(body:any,signal:AbortSignal)=>Promise<unknown>=async body=>({accepted:true,id:body.audio.id})
 const c=new RealtimeAudioController({bus:{subscribe:s=>{subscribers.set(s.id,s);return()=>subscribers.delete(s.id)},unsubscribe:id=>{subscribers.delete(id)}},
  now:()=>now,account:()=>account,allowed:()=>allowed,request:async(_path,_method,body,signal)=>{requests.push({body,signal});return respond(body,signal)},error:()=>{},log:(event,detail)=>logs.push({event,...detail})})
 const authority={lease:"lease",clientSession:"client",source:"meta",account:"user",configuration:{node_id:"phone",session_id:"node",revision:1}}
 const pcm=(bytes:number,end:number,fill=1)=>{now=end;[...subscribers.values()][0]?.audio?.pcm(new Uint8Array(bytes).fill(fill),end-bytes/32,end)}
 return {c,authority,subscribers,requests,logs,pcm,setNow:(value:number)=>{now=value},setResponse:(r:typeof respond)=>{respond=r},setAllowed:(x:boolean)=>{allowed=x},setAccount:(s:string)=>{account=s}}
}
test("raw-byte SHA256 keeps high bits and text wrapper unchanged",()=>{
 expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
 expect(sha256Bytes(new Uint8Array([0,128,255]))).toBe(new Bun.CryptoHasher("sha256").update(new Uint8Array([0,128,255])).digest("hex"))
})
test("shared sink recuts exact 100ms PCM, keeps timing and sends no visual result",async()=>{
 const f=fixture();f.c.configure(f.authority);f.pcm(1280,1040);expect(f.requests).toHaveLength(0)
 f.pcm(1920,1100);await flush();const b=f.requests[0].body
 expect(b.kind).toBe("audio");expect(b.result).toBeUndefined();expect(b.frame).toBeUndefined()
 expect(b.audio.start_ms).toBe(1000);expect(b.audio.end_ms).toBe(1100);expect(Buffer.from(b.audio.pcm,"base64")).toHaveLength(3200)
 expect(b.audio.sha256).toBe(sha256Bytes(Buffer.from(b.audio.pcm,"base64")));expect(b.clock.basis).toBe("phone_js_clock_pair")
 f.c.stop();expect(f.subscribers.size).toBe(0)
})
test("uploads serialize, overflow is bounded and explicitly advances stream generation",async()=>{
 const f=fixture(),held=deferred();f.setResponse(()=>held.promise);f.c.configure(f.authority)
 f.pcm(3200,1100);const generation=f.requests[0].body.audio.generation;expect(typeof generation).toBe("string");expect(generation).toMatch(/^audio-[0-9]+$/)
 for(let i=1;i<=20;i++) f.pcm(3200,1100+i*100)
 expect(f.requests).toHaveLength(1);expect(f.requests[0].signal.aborted).toBe(true)
 expect(f.c.snapshot().queued).toBe(0);expect(f.c.snapshot().generation).not.toBe(generation)
 expect(f.logs.some(x=>x.reason==="upload_overflow")).toBe(true)
 held.resolve({accepted:true,id:f.requests[0].body.audio.id});await flush();expect(f.requests).toHaveLength(1);f.c.stop()
})
test("capture gap never joins syllables across generations; stop/revision ignore late upload",async()=>{
 const f=fixture(),held=deferred();f.c.configure(f.authority);f.pcm(1600,1050);f.pcm(1600,2050);expect(f.requests).toHaveLength(0)
 f.pcm(1600,2100);await flush();expect(f.requests[0].body.audio.start_ms).toBe(2000)
 f.setResponse(()=>held.promise);f.pcm(3200,2200);const old=f.requests[1]
 f.c.configure({...f.authority,configuration:{...f.authority.configuration,revision:2}});expect(old.signal.aborted).toBe(true)
 held.resolve({accepted:true,id:old.body.audio.id});await flush();f.setResponse(async body=>({accepted:true,id:body.audio.id}));f.pcm(3200,2300);await flush()
 expect(f.requests.at(-1)!.body.configuration.revision).toBe(2);expect(f.requests.at(-1)!.body.audio.generation).not.toBe(old.body.audio.generation)
 f.c.stop();expect(f.subscribers.size).toBe(0)
})
test("account loss, authority expiry and source pause cannot continue old audio",async()=>{
 const f=fixture();f.c.configure(f.authority);f.setAccount("other");f.pcm(3200,1100);expect(f.requests).toHaveLength(0);expect(f.subscribers.size).toBe(0)
 f.setAccount("user");f.c.configure(f.authority);f.setAllowed(false);f.c.tick();expect(f.subscribers.size).toBe(0)
 f.setAllowed(true);f.c.configure(f.authority);f.pcm(1600,2050);[...f.subscribers.values()][0].audio!.paused!();f.pcm(1600,2100);expect(f.requests).toHaveLength(0);f.c.stop()
})
test("malformed or unsupported audio configs are rejected; absence preserves old config",()=>{
 validateAudioInput(undefined);validateAudioInput({enabled:true,format:"pcm_s16le",sample_rate:16000,channels:1,packet_ms:100})
 for(const value of [null,{},true,{enabled:true,format:"pcm_s16le",sample_rate:48000,channels:1,packet_ms:100}]) expect(()=>validateAudioInput(value)).toThrow()
})

test("rejected upload releases only its sink until an authorized config refresh",async()=>{
 const f=fixture();f.setResponse(async()=>({accepted:false}));f.c.configure(f.authority);f.pcm(3200,1100);await flush()
 expect(f.subscribers.size).toBe(0);expect(f.requests).toHaveLength(1)
 f.pcm(3200,1200);await flush();expect(f.requests).toHaveLength(1)
 f.setResponse(async body=>({accepted:true,id:body.audio.id}));f.c.configure(f.authority);f.pcm(3200,1300);await flush();expect(f.requests).toHaveLength(2);f.c.stop()
})

test("500ms transport preserves continuous PCM and anchors each parent chunk end",async()=>{
 const f=fixture();f.c.configure(f.authority,500)
 for(let i=1;i<=10;i++){f.pcm(3200,1000+i*100,i);await flush()}
 expect(f.requests).toHaveLength(2)
 const [a,b]=f.requests.map(x=>x.body.audio)
 expect([a.start_ms,a.end_ms,b.start_ms,b.end_ms]).toEqual([1000,1500,1500,2000]);expect(a.generation).toBe(b.generation)
 const content=Buffer.concat([Buffer.from(a.pcm,"base64"),Buffer.from(b.pcm,"base64")])
 for(let i=0;i<10;i++)expect(content.subarray(i*3200,(i+1)*3200).every(x=>x===i+1)).toBe(true)
 expect(f.c.snapshot().bufferedMs).toBe(0);f.c.stop()
})
test("500ms overload bound remains two seconds, including partial and in-flight PCM",async()=>{
 const f=fixture(),held=deferred();f.setResponse(()=>held.promise);f.c.configure(f.authority,500)
 for(let i=1;i<=20;i++)f.pcm(3200,1000+i*100)
 expect(f.requests).toHaveLength(1);expect(f.c.snapshot().queued).toBe(3);expect(f.c.snapshot().bufferedMs).toBe(2000)
 const generation=f.c.snapshot().generation;f.pcm(3200,3100)
 expect(f.requests[0].signal.aborted).toBe(true);expect(f.c.snapshot().generation).not.toBe(generation);expect(f.c.snapshot().queued).toBe(0)
 expect(f.logs.some(x=>x.reason==="upload_overflow")).toBe(true)
 held.resolve({accepted:true,id:f.requests[0].body.audio.id});await flush();expect(f.c.snapshot().bufferedMs).toBe(0);f.c.stop()
})
test("partial 500ms tail waits for real samples; revoke never pads or sends stale tail",async()=>{
 const f=fixture();f.c.configure(f.authority,500)
 for(let i=1;i<=6;i++){f.pcm(3200,1000+i*100);await flush()}
 expect(f.requests).toHaveLength(1);expect(f.c.snapshot().bufferedMs).toBe(100)
 f.c.stop();expect(f.c.snapshot().bufferedMs).toBe(0)
 f.c.configure({...f.authority,configuration:{...f.authority.configuration,revision:2}},500)
 for(let i=1;i<=4;i++){f.pcm(3200,2000+i*100);await flush()}
 expect(f.requests).toHaveLength(1)
 f.pcm(3200,2500);await flush();expect(f.requests).toHaveLength(2)
 expect(f.requests[1].body.audio.start_ms).toBe(2000);expect(f.requests[1].body.audio.end_ms).toBe(2500);f.c.stop()
})
test("transport packet size is explicit configuration, accepts 100ms steps through one second",()=>{
 for(let packet_ms=100;packet_ms<=1000;packet_ms+=100)validateAudioInput({enabled:true,format:"pcm_s16le",sample_rate:16000,channels:1,packet_ms})
 for(const packet_ms of [0,50,150,1100,NaN,"500"])expect(()=>validateAudioInput({enabled:true,format:"pcm_s16le",sample_rate:16000,channels:1,packet_ms})).toThrow()
})

test("browser production buffer polyfill accepts plain Uint8Array subarray and 16000 high-bit bytes",async()=>{
 const {runInNewContext}=await import("node:vm")
 const {createHash}=await import("node:crypto")
 const {resolve}=await import("node:path")
 const built=await Bun.build({entrypoints:[resolve(import.meta.dir,"realtime-audio.ts")],target:"browser",format:"cjs",plugins:[{name:"production-buffer",setup(build){build.onResolve({filter:/^buffer$/},()=>({path:resolve(import.meta.dir,"../../..","node_modules/buffer/index.js")}))}}]})
 expect(built.success).toBe(true)
 const module={exports:{}} as any
 runInNewContext(`const original=Uint8Array.prototype.subarray;
 Uint8Array.prototype.subarray=function(start,end){const view=original.call(this,start,end);Object.setPrototypeOf(view,Uint8Array.prototype);return view};\n`+await built.outputs[0].text(),{module,exports:module.exports,AbortController,performance,console,setTimeout,clearTimeout})
 const subscribers=new Map<string,any>(),requests:any[]=[],logs:any[]=[]
 const c=new module.exports.RealtimeAudioController({bus:{subscribe:(s:any)=>{subscribers.set(s.id,s);return()=>subscribers.delete(s.id)},unsubscribe:(id:string)=>subscribers.delete(id)},now:()=>1000,account:()=>"u",allowed:()=>true,request:async(_p:any,_m:any,body:any)=>{requests.push(body);return{accepted:true,id:body.audio.id}},error:(e:any)=>{throw e},log:(e:any,d:any)=>logs.push({event:e,...d})})
 c.configure({lease:"l",clientSession:"s",source:"mic",account:"u",configuration:{node_id:"n",session_id:"s",revision:1}},500)
 let seed=123;const raw=Uint8Array.from({length:32000},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24})
 // Actual 20ms callback sizes; second packet checks retained remainder's type too.
 for(let i=0;i<raw.length;i+=640){subscribers.values().next().value.audio.pcm(raw.subarray(i,i+640),i/32,(i+640)/32);await flush()}
 expect(requests.length).toBe(2)
 for(let i=0;i<2;i++){const a=requests[i].audio,expected=raw.subarray(i*16000,(i+1)*16000);expect(a.pcm.length).toBe(21336);expect(Buffer.from(a.pcm,"base64")).toEqual(Buffer.from(expected));expect(a.sha256).toBe(createHash("sha256").update(expected).digest("hex"));expect(a.end_ms-a.start_ms).toBe(500)}
 const encoded=logs.filter(x=>x.event==="AIOS_REALITY_AUDIO_ENCODING");expect(encoded.length).toBe(1);expect(encoded[0].bytes).toBe(16000);expect(encoded[0].expected_bytes).toBe(16000);expect(encoded[0].code).toBe("PCM_BASE64_READY");c.stop()
})

test("upload diagnostics expose bounded code and clock metadata without error content or PCM",async()=>{
 const f=fixture();f.setResponse(async()=>{throw Object.assign(Error("private phrase"),{code:"REALITY_AUDIO_CLOCK_UNMAPPED"})});f.c.configure(f.authority,500);f.pcm(16000,2000);await flush()
 const diagnostic=f.logs.find(x=>x.event==="AIOS_REALITY_AUDIO_UPLOAD_ERROR")
 expect(diagnostic).toMatchObject({code:"REALITY_AUDIO_CLOCK_UNMAPPED",packet_end:2000,source_now:2000,clock_lead_ms:0})
 expect(JSON.stringify(f.logs)).not.toContain("private phrase");expect(diagnostic.pcm).toBeUndefined()
})

test("actual NativeCodeExperiences HTTP error path exposes Hub detail as code to audio diagnostics",async()=>{
 const source=await Bun.file(import.meta.dir+"/native-experiences.ts").text()
 const start=source.indexOf('  async request<T = unknown>('),end=source.indexOf('  /** A declaration',start)
 expect(start).toBeGreaterThan(0);expect(end).toBeGreaterThan(start)
 // Execute the current API method verbatim, with only its IO dependencies fake.
 const code=new Bun.Transpiler({loader:"ts"}).transformSync('class ActualRequest { '+source.slice(start,end)+' }; globalThis.ActualRequest=ActualRequest;')
 const env:any={};new Function("globalThis","currentSession","hubSource","BgTimer","experienceJsonFetch",code)(env,()=>({token:"test"}),()=>({config:{kind:"http",baseUrl:"https://test.invalid"}}),{setTimeout:()=>0,clearTimeout:()=>{}},async()=>new Response(JSON.stringify({detail:"REALITY_AUDIO_CLOCK_UNMAPPED"}),{status:400}))
 const api=new env.ActualRequest();api.assertActive=()=>{};api.epoch=1;api.activeRequests=new Set()
 const f=fixture();f.setResponse(body=>api.request("/api/v1/phone/perception/realtime-node/report","POST",body));f.c.configure(f.authority,500);f.pcm(16000,2000);await flush()
 expect(f.logs.find(x=>x.event==="AIOS_REALITY_AUDIO_UPLOAD_ERROR")).toMatchObject({code:"REALITY_AUDIO_CLOCK_UNMAPPED",packet_end:2000,source_now:2000})
 expect(api.activeRequests.size).toBe(0)
})

test("native sample clock survives delayed JS burst through real controller without future upload",async()=>{
 const {AudioCaptureClock}=await import("./audio-capture-clock")
 const f=fixture();f.c.configure(f.authority,500);let js=1127
 // Controller and capture mapper use the same JS clock in production; advance fixture now without PCM.
 f.setNow(js)
 const mapper=new AudioCaptureClock(()=>js,()=>js+9000,()=>{})
 for(let i=1;i<=25;i++){
   js=Math.max(1127,1000+i*20);f.setNow(js)
   const v=mapper.map({captureClock:"audio_record_monotonic",captureStream:"physical-a",captureTimestampStatus:"ready",captureFrameEnd:i*320,captureEndNativeMs:10000+i*20},640)!
   // Avoid fixture's receipt-based convenience helper: pass true mapped sample end directly.
   ;[...f.subscribers.values()][0]!.audio!.pcm(new Uint8Array(640),v.endMs-20,v.endMs,v.metadata)
 }
 await flush();expect(f.requests).toHaveLength(1)
 expect(f.requests[0].body.audio.end_ms).toBe(1500)
 expect(f.requests[0].body.audio.end_ms).toBeLessThanOrEqual(f.requests[0].body.clock.source_now_ms)
 expect(f.requests[0].body.audio.capture).toBeUndefined();f.c.stop();expect(f.subscribers.size).toBe(0)
})

test("physical sample generation change fences old uploads; light delivery jitter never advances it",async()=>{
 const f=fixture();f.c.configure(f.authority,500)
 const capture={stream:"native-a",uncertaintyMs:1.1,basis:"audio_record_sample_position" as const}
 for(let i=1;i<=35;i++) {f.setNow(1000+i*500+(i%2));const end=1000+i*500;[...f.subscribers.values()][0]!.audio!.pcm(new Uint8Array(16000),end-500,end,capture);await flush()}
 expect(f.requests).toHaveLength(35);expect(new Set(f.requests.map(r=>r.body.audio.generation)).size).toBe(1)
 f.setNow(19000);[...f.subscribers.values()][0]!.audio!.pcm(new Uint8Array(16000),18500,19000,{...capture,stream:"native-b"});await flush()
 expect(f.requests.at(-1)!.body.audio.generation).not.toBe(f.requests[0].body.audio.generation)
 f.c.stop();expect(f.subscribers.size).toBe(0)
})
