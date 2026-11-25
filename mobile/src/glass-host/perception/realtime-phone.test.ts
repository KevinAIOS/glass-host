import {realityTiming} from "../diagnostics/reality-timing"
import {PhoneRealtimeController} from "./realtime-phone"
import type {Subscriber, PerceptionFrame} from "./bus"
import type {Layer2Native} from "./layer2"

const flush = async () => {for (let i = 0; i < 100; i++) await Promise.resolve()}
const deferred = <T>() => {let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((r,j) => {resolve=r;reject=j});return {promise,resolve,reject}}
const config = (revision=1) => ({protocol:"aios.realtime-node/v0",node_id:"phone",session_id:"session",revision,lease_id:"lease",enabled:true,fps:2,
 conditions:[{id:"bottle",version:revision,text:"bottle visible",output:"final",implementation:{kind:"mobileclip.phrases-z/v0",phrases_en:["a bottle"],threshold_z:3.5}}]})
function fixture(timingScope?: () => string) {
 let now=1000, device: string|null="device", compute=true, doc: any=config(), stage=0
 const order:string[]=[], reports:any[]=[], errors:unknown[]=[], subscribers=new Map<string,Subscriber>()
 let response:(body:any)=>Promise<any>=async()=>({accepted:true})
 let legacyNative:Layer2Native|null=null, legacyOn=false
 const native={status:async()=>({available:true,version:"v1"}),setConditions:async(c:any)=>{order.push("configure:"+c[0]?.key)},
 stageFile:async(_uri:string)=>{order.push("stage");return ++stage},score:async(_id:number)=>{order.push("score");return [{key:"bottle",z:4,raw:.1}]},release:async()=>{order.push("release")}}
 const legacy={start:()=>{legacyOn=true;order.push("legacy-start")},stop:()=>{legacyOn=false;order.push("legacy-stop")},stopAndDrain:async()=>{legacyOn=false;order.push("legacy-drain")},
 tap:async(uri:string,_at:number)=>{await legacyNative?.stageFile(uri)},traceLoadState:()=>({active:legacyOn,conditions:0}),snapshot:()=>({active:legacyOn})}
 const deps={timingScope,native,legacy:(n:Layer2Native|null)=>{legacyNative=n;return legacy as any},request:async(_path:string,method:string,body?:any,_signal?:AbortSignal)=>{
 if(method==="GET"){if(doc instanceof Error)throw doc;return doc}reports.push(body);return response(body)},lease:async()=>({lease_id:"lease"}),
 bus:{subscribe:(s:Subscriber)=>{subscribers.set(s.id,s);return()=>subscribers.delete(s.id)},unsubscribe:(id:string)=>{subscribers.delete(id)}},
 deviceKey:()=>device,canCompute:()=>compute,maxFps:()=>24,now:()=>now,timers:{setInterval:()=>1,clearInterval:()=>{}},log:()=>{},error:(e:unknown)=>errors.push(e)}
 const controller=new PhoneRealtimeController(deps)
 const frame=(at:number):PerceptionFrame=>({data:"QUJD",mimeType:"image/jpeg",monotonicMs:at})
 return {controller,deps,native,legacy,order,reports,errors,subscribers,frame,setDoc:(d:any)=>{doc=d},setResponse:(r:typeof response)=>{response=r},setNow:(n:number)=>{now=n},setDevice:(d:string|null)=>{device=d},setCompute:(c:boolean)=>{compute=c}}
}

test("configuration must be ACKed before capture; tap matches frame and every match reports",async()=>{
 const f=fixture(),ack=deferred<any>();f.setResponse(b=>b.kind==="configured"?ack.promise:Promise.resolve({}))
 f.controller.start();await flush();expect(f.subscribers.size).toBe(0)
 await f.controller.tap("file",1000);expect(f.order.filter(x=>x==="stage")).toHaveLength(0)
 ack.resolve({});await flush();expect(f.subscribers.size).toBe(1)
 await f.controller.tap("file",1000);expect(f.controller.frame(f.frame(1001))).toBe(false)
 expect(f.controller.frame(f.frame(1000))).toBe(true);await flush()
 await f.controller.tap("file",1500);expect(f.controller.frame(f.frame(1500))).toBe(true);await flush()
 expect(f.reports.filter(x=>x.result).map(x=>x.result.reports[0].state)).toEqual(["match","match"])
 const mapped=f.reports.find(x=>x.result)
 expect(mapped.frame.t_ms).toBe(1000)
 expect(mapped.clock.basis).toBe("phone_js_clock_pair")
 expect(mapped.clock.source_now_ms).toBe(1000)
 expect(mapped.clock.wall_now_ms).toBeGreaterThan(1_000_000_000_000)
 expect(mapped.clock.uncertainty_ms).toBeGreaterThanOrEqual(1)
 await f.controller.stopAndDrain();expect(f.controller.snapshot().owner).toBe(null)
})

test("foreground busy and not-due shared captures never stage native work",async()=>{
 const f=fixture(),trace:any[]=[];f.deps.log=((event:string,detail:any)=>{trace.push({event,...detail})}) as any
 f.controller.start();await flush();f.setCompute(false)
 await f.controller.tap("file",1000);expect(f.order.includes("stage")).toBe(false)
 f.setCompute(true);await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 expect(trace.filter(x=>x.event==="AIOS_REALITY_COMPUTE_ADMISSION").map(x=>[x.allowed,x.blocked_taps])).toEqual([[false,1],[true,1]])
 await f.controller.tap("file",1040);await f.controller.tap("file",1499)
 expect(f.order.filter(x=>x==="stage")).toHaveLength(1)
 await f.controller.tap("file",1500);expect(f.order.filter(x=>x==="stage")).toHaveLength(2)
 await f.controller.stopAndDrain()
 const nativeTrace=trace.filter(x=>x.event==="AIOS_LAYER2_NATIVE_LEASE")
 expect(nativeTrace[0].stage).toBe("acquire")
 expect(nativeTrace.at(-1).stage).toBe("release.complete")
})

test("slow delivery never occupies native inference, delivery pressure is bounded",async()=>{
 const f=fixture(),send=deferred<any>();f.setResponse(b=>b.result?send.promise:Promise.resolve({}))
 f.controller.start();await flush()
 for(let i=0;i<4;i++){await f.controller.tap("file",1000+i*500);expect(f.controller.frame(f.frame(1000+i*500))).toBe(true);await flush()}
 expect(f.order.filter(x=>x==="score")).toHaveLength(4)
 await f.controller.tap("file",3000);expect(f.controller.frame(f.frame(3000))).toBe(false)
 expect(f.controller.snapshot().deliveries).toBe(4)
 send.resolve({});await flush();await f.controller.stopAndDrain()
})

test("stop waits for native score, invalidates late result, then releases",async()=>{
 const f=fixture(),score=deferred<any>();f.native.score=()=>score.promise
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 let done=false;const stop=f.controller.stopAndDrain().then(()=>{done=true});await flush()
 expect(done).toBe(false);expect(f.order.includes("release")).toBe(false)
 score.resolve([{key:"bottle",z:4,raw:.1}]);await stop;await flush()
 expect(f.reports.filter(x=>x.result)).toHaveLength(0);expect(f.controller.snapshot().owner).toBe(null)
})

test("switching back to legacy drains staged native input and closes realtime admission",async()=>{
 const f=fixture(),stage=deferred<number>();f.controller.start();await flush();f.native.stageFile=()=>stage.promise
 const tap=f.controller.tap("file",1000);f.setDoc(Object.assign(new Error("old Hub"),{status:404}))
 const poll=f.controller.poll();await flush();expect(f.order.includes("legacy-start")).toBe(false)
 stage.resolve(1);await tap;await poll
 expect(f.controller.snapshot().mode).toBe("legacy");expect(f.controller.snapshot().owner).toBe("legacy")
 expect(f.controller.frame(f.frame(1000))).toBe(false)
 expect(f.order.indexOf("release")).toBeLessThan(f.order.indexOf("legacy-start"))
 await f.controller.stopAndDrain()
})

test("late configured ACK after stop cannot revive subscription",async()=>{
 const f=fixture(),ack=deferred<any>();f.setResponse(()=>ack.promise);f.controller.start();await flush()
 await f.controller.stopAndDrain();ack.resolve({});await flush()
 expect(f.subscribers.size).toBe(0);expect(f.controller.snapshot().owner).toBe(null)
})

test("device change during native drain cannot apply old device config",async()=>{
 const f=fixture(),release=deferred<void>();f.controller.start();await flush();f.native.release=async()=>release.promise
 f.setDoc({...config(2),session_id:"replacement-session"});const poll=f.controller.poll();await flush()
 f.setDevice("new-device");const invalidation=f.controller.invalidate();release.resolve();await poll;await invalidation;await flush()
 expect(f.subscribers.size).toBe(0);expect(f.controller.snapshot().owner).toBe(null)
 expect(f.reports.filter(x=>x.kind==="configured")).toHaveLength(1)
 await f.controller.stopAndDrain()
})

test("failed delivery invalidates current session and stale success cannot reactivate it",async()=>{
 const f=fixture(),send=deferred<any>();f.setResponse(b=>b.result?send.promise:Promise.resolve({}))
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 send.reject(new Error("offline"));await flush()
 expect(f.subscribers.size).toBe(0);expect(f.controller.snapshot().owner).toBe(null)
 await f.controller.poll();expect(f.subscribers.size).toBe(1)
 await f.controller.stopAndDrain()
})

test("client session survives normal poll/revision but changes after disconnect and stop",async()=>{
 const f=fixture(),paths:string[]=[],request=f.deps.request
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET")paths.push(path);return request(path,method,body,signal)}
 f.controller.start();await flush();await f.controller.poll();f.setDoc(config(2));await f.controller.poll();await f.controller.poll()
 const sessions=()=>paths.map(p=>new URL(p,"http://local").searchParams.get("client_session"))
 expect(new Set(sessions()).size).toBe(1);expect(sessions()[0]).toBeTruthy()
 await f.controller.invalidate();await f.controller.poll()
 expect(sessions().at(-1)).not.toBe(sessions()[0])
 const beforeStop=sessions().at(-1);await f.controller.stopAndDrain();f.controller.start();await flush()
 expect(sessions().at(-1)).not.toBe(beforeStop);await f.controller.stopAndDrain()
})

test("a configuration GET from a stopped client session cannot configure the restarted node",async()=>{
 const f=fixture(),get=deferred<any>();let first=true;const request=f.deps.request
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET"&&first){first=false;return get.promise}return request(path,method,body,signal)}
 f.controller.start();await flush();await f.controller.stopAndDrain();f.controller.start()
 get.resolve(config());await flush()
 expect(f.reports.filter(x=>x.kind==="configured")).toHaveLength(0)
 await f.controller.poll();expect(f.reports.filter(x=>x.kind==="configured")).toHaveLength(1)
 await f.controller.stopAndDrain()
})

test("revision hot update drains old score, preserves native model and sequence, waits for new ACK",async()=>{
 const f=fixture(),oldScore=deferred<any>(),ack=deferred<any>();let statusCalls=0
 f.native.status=async()=>{statusCalls++;return {available:true,version:"v1"}}
 f.controller.start();await flush()
 await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 const score=f.native.score;f.native.score=()=>oldScore.promise
 await f.controller.tap("file",1500);f.controller.frame(f.frame(1500));await flush()
 f.setResponse(b=>b.kind==="configured"&&b.configuration.revision===2?ack.promise:Promise.resolve({}))
 f.setDoc(config(2));const updating=f.controller.poll();await flush()
 expect(f.subscribers.size).toBe(1);expect(f.order.filter(x=>x.startsWith("configure"))).toHaveLength(1)
 expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 oldScore.resolve([{key:"bottle",z:4,raw:.1}]);await flush()
 expect(f.reports.filter(x=>x.result)).toHaveLength(1)
 expect(f.subscribers.size).toBe(1);expect(f.order.filter(x=>x.startsWith("configure"))).toHaveLength(2)
 expect(statusCalls).toBe(1);expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 ack.resolve({});await updating;f.native.score=score
 expect(f.subscribers.size).toBe(1)
 await f.controller.tap("file",2000);expect(f.controller.frame(f.frame(2000))).toBe(true);await flush()
 const results=f.reports.filter(x=>x.result)
 expect(results.map(x=>x.configuration.revision)).toEqual([1,2])
 expect(results.map(x=>x.result.sequence)).toEqual([1,3])
 await f.controller.stopAndDrain();expect(f.order.filter(x=>x==="release")).toHaveLength(1)
})

test("hot update waits for stage completion and discards its old frame",async()=>{
 const f=fixture(),stage=deferred<number>();f.controller.start();await flush();f.native.stageFile=()=>stage.promise
 const staging=f.controller.tap("file",1000);f.setDoc(config(2));const update=f.controller.poll();await flush()
 expect(f.order.filter(x=>x.startsWith("configure"))).toHaveLength(1)
 stage.resolve(1);await staging;await update
 expect(f.order.filter(x=>x.startsWith("configure"))).toHaveLength(2)
 expect(f.controller.frame(f.frame(1000))).toBe(false)
 expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 await f.controller.stopAndDrain()
})

test("late old delivery failure after hot update does not invalidate new revision",async()=>{
 const f=fixture(),send=deferred<any>();f.setResponse(b=>b.result?send.promise:Promise.resolve({}))
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 f.setDoc(config(2));await f.controller.poll();send.reject(new Error("old aborted request"));await flush()
 expect(f.controller.snapshot().revision).toBe(2);expect(f.subscribers.size).toBe(1)
 expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 await f.controller.stopAndDrain()
})

test("old report 409 refreshes server revision without releasing model or resetting session",async()=>{
 const f=fixture(),send=deferred<any>(),paths:string[]=[],request=f.deps.request
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET")paths.push(path);return request(path,method,body,signal)}
 f.setResponse(b=>b.result?send.promise:Promise.resolve({}))
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 f.setDoc(config(2));send.reject(Object.assign(new Error("stale configuration"),{status:409}));await flush()
 expect(f.controller.snapshot().revision).toBe(2);expect(f.subscribers.size).toBe(1)
 expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 expect(new Set(paths.map(p=>new URL(p,"http://local").searchParams.get("client_session"))).size).toBe(1)
 f.setResponse(async()=>({}));await f.controller.tap("file",1500);f.controller.frame(f.frame(1500));await flush()
 expect(f.reports.filter(x=>x.result).map(x=>[x.configuration.revision,x.result.sequence])).toEqual([[1,1],[2,2]])
 expect(f.controller.snapshot().submitted).toBe(1) // rejected old report never becomes success
 await f.controller.stopAndDrain()
})

test("409 during an existing config GET queues one fresh read; failing read invalidates",async()=>{
 const f=fixture(),send=deferred<any>(),get=deferred<any>(),request=f.deps.request;let blocked=false,count=0
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET"){count++;if(blocked)return get.promise}return request(path,method,body,signal)}
 f.setResponse(b=>b.result?send.promise:Promise.resolve({}))
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 blocked=true;const poll=f.controller.poll();await flush()
 send.reject(Object.assign(new Error("stale"),{status:409}));await flush()
 expect(count).toBe(2);blocked=false;f.setDoc(Object.assign(new Error("lease expired"),{status:401}));get.resolve(config())
 await poll;await flush()
 expect(count).toBe(3);expect(f.controller.snapshot().owner).toBe(null);expect(f.subscribers.size).toBe(0)
 await f.controller.stopAndDrain()
})

test("one native config failure retries same authority without releasing or extending approval",async()=>{
 const f=fixture(),request=f.deps.request,retry=deferred<any>(),paths:string[]=[];let count=0
 f.controller.start();await flush()
 f.deps.request=async(path,method,body,signal)=>{
  if(method==="GET") {paths.push(path);if(++count===1)throw Object.assign(new Error("native"),{code:"RUNTIME_HTTP_FAILED"});return retry.promise}
  return request(path,method,body,signal)
 }
 const poll=f.controller.poll();await flush();expect(count).toBe(2);expect(paths[0]).toBe(paths[1])
 expect(new URL(paths[0],"http://local").searchParams.get("material_supplements")).toBe("true")
 expect(f.order.filter(x=>x==="release")).toHaveLength(0)
 f.setNow(11001);await f.controller.tap("file",11001);expect(f.order.includes("stage")).toBe(false)
 retry.resolve(config());await poll
 expect(f.controller.snapshot().revision).toBe(1);expect(f.order.filter(x=>x.startsWith("configure:"))).toHaveLength(1)
 expect(f.reports.filter(x=>x.kind==="configured")).toHaveLength(1)
 await f.controller.tap("file",11500);expect(f.controller.frame(f.frame(11500))).toBe(true);await flush()
 await f.controller.stopAndDrain()
})

test("two native config failures invalidate, with no third request",async()=>{
 const f=fixture();f.controller.start();await flush();let count=0
 f.deps.request=async()=>{count++;throw Object.assign(new Error("native"),{code:"RUNTIME_HTTP_FAILED"})}
 await f.controller.poll();expect(count).toBe(2);expect(f.subscribers.size).toBe(0)
 expect(f.controller.snapshot().owner).toBe(null);expect(f.order.filter(x=>x==="release")).toHaveLength(1)
 await f.controller.stopAndDrain()
})

test("stop during failed config exchange prevents retry",async()=>{
 const f=fixture(),get=deferred<any>();f.controller.start();await flush();let count=0
 f.deps.request=async()=>{count++;return get.promise}
 const poll=f.controller.poll();await flush();await f.controller.stopAndDrain()
 get.reject(Object.assign(new Error("native"),{code:"RUNTIME_HTTP_FAILED"}));await poll
 expect(count).toBe(1);expect(f.controller.snapshot().owner).toBe(null)
})

test("config recovery never retries authorization, conflict, abort or other native errors",async()=>{
 for(const error of [Object.assign(new Error(),{status:401}),Object.assign(new Error(),{status:403}),
  Object.assign(new Error(),{status:409}),Object.assign(new Error(),{code:"RUNTIME_HTTP_FAILED",name:"AbortError"}),
  Object.assign(new Error(),{code:"RUNTIME_HTTP_REJECTED"}),Object.assign(new Error(),{code:"PERMISSION_DENIED"})]) {
  const f=fixture();f.controller.start();await flush();let count=0
  f.deps.request=async()=>{count++;throw error};await f.controller.poll();expect(count).toBe(1)
  await f.controller.stopAndDrain()
 }
})

test("native report failure is never retried as a config recovery",async()=>{
 const f=fixture();let calls=0
 f.setResponse(async body=>{if(body.result){calls++;throw Object.assign(new Error("native"),{code:"RUNTIME_HTTP_FAILED"})}return {}})
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 expect(calls).toBe(1);expect(f.controller.snapshot().owner).toBe(null)
 await f.controller.stopAndDrain()
})

test("config diagnostics preserve exact source/node failures without payloads or new retries",async()=>{
 for(const code of ["SOURCE_LEASE_CHANGED","SOURCE_REPLACED","REALITY_SOURCE_EXPIRED","NODE_REJECTED",
  "NODE_INIT_TIMEOUT","NODE_TRANSPORT_CLOSED","NODE_TRANSPORT_CHANGED","NODE_TRANSPORT_CAPACITY",
  "SOURCE_LEASE_CHANGED private-lease-token","PRIVATE_ACCOUNT_IDENTIFIER"]) {
  const f=fixture(),logs:Array<{event:string;detail:Record<string,unknown>}>=[]
  f.deps.log=((event:string,detail:Record<string,unknown>)=>logs.push({event,detail})) as any
  f.controller.start();await flush();let calls=0
  f.deps.request=async()=>{calls++;throw Object.assign(new Error("private response body"),{status:409,code})}
  await f.controller.poll()
  const diagnostic=logs.find(x=>x.event==="AIOS_REALITY_NODE_PHASE"&&x.detail.stage==="poll.failed")
  expect(diagnostic?.detail).toMatchObject({status:409,code:code.startsWith("PRIVATE_")||code.includes(" ")?"UNCLASSIFIED":code})
  expect(JSON.stringify(logs)).not.toContain("private")
  expect(JSON.stringify(logs)).not.toContain("PRIVATE_ACCOUNT_IDENTIFIER")
  expect(calls).toBe(1)
  expect(f.subscribers.size).toBe(0)
  await f.controller.stopAndDrain()
 }
})

test("input-only forwards Bus JPEG without staging or acquiring a recognition model",async()=>{
 const f=fixture(),ack=deferred<any>();f.setDoc({...config(),conditions:[],input_only:true})
 f.setResponse(b=>b.kind==="configured"?ack.promise:Promise.resolve({}))
 f.controller.start();await flush();expect(f.subscribers.size).toBe(0)
 ack.resolve({});await flush();expect(f.subscribers.size).toBe(1)
 for(const at of [1000,1500]) {
  await f.controller.tap("file",at)
  expect(f.controller.frame(f.frame(at))).toBe(true);await flush()
  expect(f.controller.frame(f.frame(at+1))).toBe(false)
 }
 const delivered=f.reports.filter(x=>x.result)
 expect(delivered.map(x=>x.result.sequence)).toEqual([1,2])
 expect(delivered.map(x=>x.result.reports)).toEqual([[],[]])
 expect(delivered[0].frame).toMatchObject({source:"device",t_ms:1000,jpeg:"QUJD"})
 expect(delivered[0].result).toMatchObject({node_id:"phone",session_id:"session",revision:1,accepted:true})
 expect(f.order.filter(x=>x==="score")).toHaveLength(0)
 expect(f.controller.snapshot()).toMatchObject({scored:0,inputFrames:2,owner:null})
 expect(f.order).not.toContain("stage")
 await f.controller.stopAndDrain()
})

test("input-only coexists with local conditions; default empty config remains inactive",async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[]});f.controller.start();await flush();expect(f.subscribers.size).toBe(0)
 f.setDoc({...config(2),input_only:true});await f.controller.poll()
 await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 expect(f.order.filter(x=>x==="score")).toHaveLength(1)
 expect(f.reports.filter(x=>x.result)[0].result.reports[0].state).toBe("match")
 await f.controller.stopAndDrain()
})

test("input-only revocation immediately closes frame admission without native staging",async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true})
 f.controller.start();await flush();await f.controller.tap("old",1000)
 expect(f.order).not.toContain("stage")
 f.setDoc({...config(2),conditions:[],input_only:false});await f.controller.poll()
 expect(f.subscribers.size).toBe(0);expect(f.controller.frame(f.frame(1000))).toBe(false)
 expect(f.reports.filter(x=>x.result)).toHaveLength(0)
 await f.controller.stopAndDrain()
})
test("input-only disconnect closes input and never waits for an unused model",async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true})
 f.native.stageFile=()=>{throw Error("must not stage")};f.native.score=()=>{throw Error("must not score")}
 f.controller.start();await flush();f.setDevice(null);await f.controller.invalidate()
 expect(f.subscribers.size).toBe(0);expect(f.controller.frame(f.frame(1000))).toBe(false)
 expect(f.controller.snapshot().owner).toBe(null)
 await f.controller.stopAndDrain()
})
test("cloud forwarder and existing native implementation run concurrently, with one native owner",async()=>{
 const f=fixture(),stage=deferred<number>();f.setDoc({...config(),conditions:[],input_only:true,legacy_coexist:true})
 f.controller.start();await flush();f.native.stageFile=()=>stage.promise
 const legacyWork=f.controller.tap("file",1000)
 expect(f.controller.snapshot().owner).toBe("legacy")
 expect(f.controller.frame(f.frame(1000))).toBe(true);await flush()
 expect(f.reports.find(x=>x.result).result.reports).toEqual([])
 expect(f.order.filter(x=>x.startsWith("configure:"))).toHaveLength(0)
 expect(f.order).not.toContain("score")
 let stopped=false;const stop=f.controller.stopAndDrain().then(()=>{stopped=true});await flush();expect(stopped).toBe(false)
 stage.resolve(1);await legacyWork;await stop;expect(f.controller.snapshot().owner).toBe(null)
})
test("cloud config and report failures do not stop the independent legacy observer",async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true,legacy_coexist:true})
 f.controller.start();await flush()
 f.setResponse(async b=>{if(b.frame)throw Object.assign(Error("cloud down"),{status:503});return {}})
 f.controller.frame(f.frame(1000));await flush()
 expect(f.controller.traceLoadState().active).toBe(true);expect(f.controller.snapshot().owner).toBe("legacy")
 f.setDoc(Object.assign(Error("budget exhausted"),{status:503}));await f.controller.poll()
 expect(f.controller.traceLoadState().active).toBe(true)
 await f.controller.tap("old-observer",1500);expect(f.order).toContain("stage")
 expect(f.controller.frame(f.frame(1500))).toBe(false)
 const starts=f.order.filter(x=>x==="legacy-start").length,stops=f.order.filter(x=>x==="legacy-stop").length,releases=f.order.filter(x=>x==="release").length
 f.setDoc({...config(),conditions:[],input_only:true,legacy_coexist:true});f.setResponse(async b=>({accepted:true,id:b.frame?.id}));await f.controller.poll()
 expect(f.order.filter(x=>x==="legacy-start")).toHaveLength(starts)
 expect(f.order.filter(x=>x==="legacy-stop")).toHaveLength(stops)
 expect(f.order.filter(x=>x==="release")).toHaveLength(releases)
 f.setNow(2000);expect(f.controller.frame(f.frame(2000))).toBe(true);await flush()
 await f.controller.stopAndDrain()
})
test("coexist config with native conditions is rejected without sharing a singleton",async()=>{
 const f=fixture();f.setDoc({...config(),legacy_coexist:true});f.controller.start();await flush()
 expect(f.errors.some(e=>String(e).includes("REALITY_COEXIST_CONFIG_INVALID"))).toBe(true)
 expect(f.order).not.toContain("legacy-start");expect(f.order).not.toContain("score")
 await f.controller.stopAndDrain()
})

test("input_only is explicit boolean and enabled still controls capture",async()=>{
 for(const doc of [{...config(),conditions:[],input_only:"true"},{...config(),enabled:false,conditions:[],input_only:true}]) {
  const f=fixture();f.setDoc(doc);f.controller.start();await flush()
  expect(f.subscribers.size).toBe(0);await f.controller.tap("file",1000);expect(f.order.includes("stage")).toBe(false)
  await f.controller.stopAndDrain()
 }
})

const program=()=>({program_id:'program',binding_id:'binding',generation:4,subscription:{id:'sub',version:1},package_name:'app',experience_slug:'experience',mount_id:'mount'})
test('program references do not wait for upload; report uses original frame and Host binding',async()=>{
 const f=fixture(),upload=deferred<any>();f.setDoc({...config(),programs:[program()]});f.setResponse(b=>b.result?upload.promise:Promise.resolve({accepted:true}))
 f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame)
 const refs=f.controller.programReferences(frame,'app','stream');expect(refs).toHaveLength(1);expect(f.controller.programReferences(frame,'other','stream')).toHaveLength(0)
 let finished=false;const pending=f.controller.reportProgram('app','stream',{ref:refs[0].ref,state:'match'},async()=>({experience_slug:'experience',mount_id:'mount'})).then(()=>{finished=true})
 await flush();expect(finished).toBe(false);expect(f.reports.filter(x=>x.program_id)).toHaveLength(0)
 upload.resolve({accepted:true,id:'phone-1'});await pending
 const sent=f.reports.find(x=>x.program_id);expect(sent).toMatchObject({program_id:'program',generation:4,sequence:1,event_frame_id:'phone-1',evidence_frame_ids:['phone-1'],mount_id:'mount',experience_slug:'experience'})
 expect(sent.frame).toBeUndefined();expect(sent.jpeg).toBeUndefined();await f.controller.stopAndDrain()
})
test('program reports reject cross-stream, forged JPEG, revocation and changed owner',async()=>{
 const f=fixture();f.setResponse(b=>Promise.resolve({accepted:true,id:b.frame?.id}));f.setDoc({...config(),programs:[program()]});f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame);await flush()
 const ref=f.controller.programReferences(frame,'app','stream')[0].ref;const auth=async()=>({experience_slug:'experience',mount_id:'mount'})
 await expect(f.controller.reportProgram('other','stream',{ref,state:'match'},auth)).rejects.toThrow()
 await expect(f.controller.reportProgram('app','other',{ref,state:'match'},auth)).rejects.toThrow()
 await expect(f.controller.reportProgram('app','stream',{ref,state:'match',jpeg:'forged'},auth)).rejects.toThrow()
 await expect(f.controller.reportProgram('app','stream',{ref,state:'match'},async()=>({experience_slug:'wrong',mount_id:'mount'}))).rejects.toThrow('OWNER_MISMATCH')
 f.controller.revokeProgramStream('stream');await expect(f.controller.reportProgram('app','stream',{ref,state:'match'},auth)).rejects.toThrow();expect(f.reports.filter(x=>x.program_id)).toHaveLength(0);await f.controller.stopAndDrain()
})
test('program pending report cannot survive stop or rejected input upload',async()=>{
 const f=fixture(),upload=deferred<any>();f.setDoc({...config(),programs:[program()]});f.setResponse(b=>b.result?upload.promise:Promise.resolve({accepted:true}));f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame);const ref=f.controller.programReferences(frame,'app','stream')[0].ref
 const pending=f.controller.reportProgram('app','stream',{ref,state:'match'},async()=>({experience_slug:'experience',mount_id:'mount'}));const rejected=expect(pending).rejects.toThrow();await flush();const stopped=f.controller.stopAndDrain();upload.resolve({accepted:true,id:'phone-1'});await stopped;await rejected;expect(f.reports.filter(x=>x.program_id)).toHaveLength(0)
})
test('program report rejects successful HTTP without exact admitted frame receipt',async()=>{
 for(const receipt of [{},{accepted:false,id:'phone-1'},{accepted:true,id:'other'}]){
 const f=fixture();f.setDoc({...config(),programs:[program()]});f.setResponse(()=>Promise.resolve(receipt));f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame);const ref=f.controller.programReferences(frame,'app','stream')[0].ref;await flush()
 await expect(f.controller.reportProgram('app','stream',{ref,state:'match'},async()=>({experience_slug:'experience',mount_id:'mount'}))).rejects.toThrow('UPLOAD_REJECTED');expect(f.reports.filter(x=>x.program_id)).toHaveLength(0);await f.controller.stopAndDrain()
 }
})
test('program-only observes without recognition and rechecks revoke after authorization',async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true,programs:[program()]});f.setResponse(b=>Promise.resolve({accepted:true,id:b.frame?.id}));f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame);await flush();expect(f.order).not.toContain('score');const ref=f.controller.programReferences(frame,'app','stream')[0].ref
 await expect(f.controller.reportProgram('app','stream',{ref,state:'match'},async()=>{f.controller.revokeProgramStream('stream');return {experience_slug:'experience',mount_id:'mount'}})).rejects.toThrow();expect(f.reports.filter(x=>x.program_id)).toHaveLength(0);await f.controller.stopAndDrain()
})
test('malformed or duplicate program bindings never enable capture',async()=>{
 for(const programs of [{},[program(),program()],[{...program(),generation:0}],...([0,-1,30001,Infinity,NaN,1.5,'30000',null].map(retention_ms=>[{...program(),retention_ms}])),[{...program(),subscription:{id:'s',version:0}}],[{...program(),mount_id:''}],[{...program(),package_name:'bad / package'}],Array.from({length:33},(_,i)=>({...program(),binding_id:'b'+i}))]){
 const f=fixture();f.setDoc({...config(),programs});f.controller.start();await flush();expect(f.errors.length).toBeGreaterThan(0);expect(f.subscribers.size).toBe(0);await f.controller.stopAndDrain()
 }
})
test('program rejects duplicate evidence or event absent before network',async()=>{
 const f=fixture();f.setDoc({...config(),programs:[program()]});f.setResponse(b=>Promise.resolve({accepted:true,id:b.frame?.id}));f.controller.start();await flush();await f.controller.tap('file',1000);const frame=f.frame(1000);f.controller.frame(frame);await flush();const ref=f.controller.programReferences(frame,'app','stream')[0].ref
 for(const evidence_refs of [[ref,ref],['other']])await expect(f.controller.reportProgram('app','stream',{ref,state:'match',evidence_refs},async()=>({experience_slug:'experience',mount_id:'mount'}))).rejects.toThrow('REPORT_INVALID')
 expect(f.reports.filter(x=>x.program_id)).toHaveLength(0);await f.controller.stopAndDrain()
})

test('program negotiated material window survives five samples and rechecks after authorization',async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true,programs:[{...program(),retention_ms:30000}]});f.setResponse(b=>Promise.resolve({accepted:true,id:b.frame?.id}));f.controller.start();await flush()
 const refs:string[]=[]
 for(let i=0;i<5;i++){const now=1000+i*3000;f.setNow(now);await f.controller.poll();await f.controller.tap('file',now);const frame=f.frame(now);expect(f.controller.frame(frame)).toBe(true);await flush();const ref=f.controller.programReferences(frame,'app','stream')[0];expect(ref.retention_ms).toBe(30000);expect(ref.expires_at_ms).toBe(now+30000);refs.push(ref.ref)}
 await f.controller.reportProgram('app','stream',{ref:refs[4],state:'match',evidence_refs:refs},async()=>{f.setNow(13500);return{experience_slug:'experience',mount_id:'mount'}})
 expect(f.reports.filter(x=>x.program_id)[0].evidence_frame_ids).toEqual(['phone-1','phone-2','phone-3','phone-4','phone-5'])
 f.setNow(30500);await f.controller.poll()
 await expect(f.controller.reportProgram('app','stream',{ref:refs[4],state:'match',evidence_refs:refs},async()=>{f.setNow(31001);return{experience_slug:'experience',mount_id:'mount'}})).rejects.toThrow('FRAME_EXPIRED')
 expect(f.reports.filter(x=>x.program_id)).toHaveLength(1);await f.controller.stopAndDrain()
})

test("configured ACK 409 revokes old work but preserves client session for next revision",async()=>{
 const f=fixture(),ack=deferred<any>(),oldSend=deferred<any>(),paths:string[]=[],events:any[]=[],request=f.deps.request
 Object.assign(f.deps,{log:(event:string,detail:unknown)=>events.push({event,...detail as object})})
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET")paths.push(path);return request(path,method,body,signal)}
 f.setResponse(b=>b.result?oldSend.promise:b.configuration.revision===2?ack.promise:Promise.resolve({}))
 f.controller.start();await flush()
 await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 await f.controller.tap("old-file",1500)
 f.setDoc(config(2));const update=f.controller.poll();await flush()
 expect(f.subscribers.size).toBe(1)
 ack.reject(Object.assign(new Error("conflict"),{status:409}));await update
 expect(f.subscribers.size).toBe(0);expect(f.controller.snapshot().owner).toBe(null)
 expect(f.controller.frame(f.frame(1500))).toBe(false);expect(f.errors).toHaveLength(0)
 expect(paths).toHaveLength(2)
 expect(events.filter(e=>e.reason==="configured_ack_conflict")).toHaveLength(1)
 f.setDoc(config(3));await f.controller.poll()
 expect(f.controller.snapshot().revision).toBe(3);expect(f.subscribers.size).toBe(1)
 expect(new Set(paths.map(p=>new URL(p,"http://local").searchParams.get("client_session"))).size).toBe(1)
 expect(f.controller.frame(f.frame(1500))).toBe(false)
 oldSend.reject(Object.assign(new Error("old failure"),{status:500}));await flush()
 expect(f.controller.snapshot().revision).toBe(3);expect(f.subscribers.size).toBe(1)
 expect(events.find(e=>e.stage==="report.failed")).toMatchObject({status:500,code:"UNCLASSIFIED",current:false})
 f.setResponse(async()=>({accepted:true}));await f.controller.tap("new-file",2000)
 expect(f.controller.frame(f.frame(2000))).toBe(true);await flush()
 expect(f.reports.filter(x=>x.result).map(x=>x.configuration.revision)).toEqual([1,3])
 expect(f.reports.filter(x=>x.result).map(x=>[x.frame.id,x.result.sequence])).toEqual([["phone-1",1],["phone-2",2]])
 await f.controller.stopAndDrain()
})

test("late configured ACK conflict cannot invalidate changed source or preserve its old identity",async()=>{
 const f=fixture(),ack=deferred<any>(),paths:string[]=[],request=f.deps.request
 f.deps.request=async(path,method,body,signal)=>{if(method==="GET")paths.push(path);return request(path,method,body,signal)}
 f.controller.start();await flush()
 f.setResponse(b=>b.configuration.revision===2?ack.promise:Promise.resolve({}))
 f.setDoc(config(2));const update=f.controller.poll();await flush()
 f.setDevice("replacement-device");await f.controller.invalidate()
 ack.reject(Object.assign(new Error("old source conflict"),{status:409}));await update
 f.setDoc({...config(3),session_id:"replacement-session"});await f.controller.poll()
 const sessions=paths.map(p=>new URL(p,"http://local").searchParams.get("client_session"))
 expect(sessions[0]).toBe(sessions[1]);expect(sessions[2]).not.toBe(sessions[0])
 expect(f.controller.snapshot().revision).toBe(3);expect(f.subscribers.size).toBe(1)
 expect(f.controller.frame(f.frame(1000))).toBe(false)
 await f.controller.stopAndDrain()
})

test("ACK recovery preserves report order for an unchanged subscription in real Runtime",async()=>{
 const {RealityRuntime}=await import("../../../../aios/reality-runtime/reality-system/runtime.mjs")
 const jpeg=Buffer.from([255,216,255,217]).toString("base64") // contract bytes, no vision claim
 const received:any[]=[],outcomes:any[]=[]
 // Real Runtime admission/order/delivery; local tool transport only, no network or model.
 let runtime:any
 const ctx={tools:{register:()=>()=>{},execute:async(call:any)=>({value:await runtime.dispatch(call.arguments.token,call.signal)})}}
 runtime=new RealityRuntime(ctx,{reportPolicy:"every-match",driverFactory:()=>({start:async()=>{},configure:async()=>{},pushFrame:()=>{},status:()=>({}),stop:async()=>{}}),
 deliver:async(payload:any)=>{received.push(payload);return {accepted:true,context_ready:true}}})
 const f=fixture(),ack=deferred<any>()
 try {
  await runtime.start();runtime.putSubscription({id:"bottle",text:"bottle visible",experience:"receiver"});await flush()
  const doc=()=>({...config(runtime.generation),conditions:config().conditions}) // bottle version stays 1
  f.setDoc(doc())
  f.setResponse(async b=>{
   if(b.kind==="configured") {if(b.configuration.revision===2)return ack.promise;return {}}
   runtime.pushFrame(b.frame)
   const row=b.result.reports[0]
   const result=await runtime.report({name:"report_subscription",arguments:{subscription_id:row.id,version:row.version,state:row.state,evidence_frame_ids:row.evidence_frame_ids,event_frame_id:row.event_frame_id},
    responseId:`${b.result.session_id}:${b.result.sequence}`,callId:`${b.result.sequence}:${row.id}`,
    snapshot:{generation:b.configuration.revision,sequence:b.result.sequence,frameIds:[b.frame.id],latestSourceMs:b.frame.t_ms}})
   outcomes.push(result);return result
  })
  f.controller.start();await flush()
  const observe=async(at:number)=>{await f.controller.tap("file",at);expect(f.controller.frame({...f.frame(at),data:jpeg})).toBe(true);await flush()}
  await observe(1000);expect(received).toHaveLength(1)
  runtime.putSubscription({id:"other",text:"other",experience:"other"});await flush()
  f.setDoc(doc());const updating=f.controller.poll();await flush()
  ack.reject(Object.assign(new Error("revision raced"),{status:409}));await updating
  runtime.deleteSubscription("other");await flush();f.setDoc(doc());await f.controller.poll()
  await observe(1500)
  expect(outcomes.map(r=>r.invoked)).toEqual([true,true])
  expect(received.map(p=>p.subscription.version)).toEqual([1,1])
  expect(received.map(p=>p.context.observation_sequence)).toEqual([1,2])
  expect(new Set(received.map(p=>p.response_id)).size).toBe(2)
 } finally {await f.controller.stopAndDrain();await runtime.stop()}
})

test("accepted report response timeout aborts sibling sends once; renewed session rejects old authority",async()=>{
 const f=fixture(),pending=Array.from({length:4},()=>deferred<any>()),request=f.deps.request
 const paths:string[]=[],aborted:number[]=[],accepted:string[]=[],phases:any[]=[]
 let reportIndex=0
 f.deps.log=(_tag:string,detail?:any)=>{if(detail)phases.push(detail)}
 f.deps.request=async(path,method,body,signal)=>{
  if(method==="GET")paths.push(path)
  if(!body?.result)return request(path,method,body,signal)
  const i=reportIndex++
  if(i>=4)return {accepted:true,id:body.frame.id}
  // The server has admitted the frame; only its response is still pending.
  accepted.push(body.frame.id)
  signal?.addEventListener("abort",()=>{
   aborted.push(i)
   // Keep one non-cooperative old transport alive to test a late success.
   if(i!==3)pending[i].reject(Object.assign(new Error("cancelled sibling"),{name:"AbortError"}))
  },{once:true})
  return pending[i].promise
 }
 f.controller.start();await flush()
 for(let i=0;i<4;i++){
  f.setNow(1000+i*500);await f.controller.tap("file",1000+i*500)
  expect(f.controller.frame(f.frame(1000+i*500))).toBe(true);await flush()
 }
 expect(accepted).toHaveLength(4);expect(f.controller.snapshot().deliveries).toBe(4)
 const firstSession=new URL(paths[0],"http://local").searchParams.get("client_session")
 const beforeFailure=f.controller.snapshot()
 // Inject the observed timer outcome, not an actual eight-second network wait.
 pending[0].reject(Object.assign(new Error("request timed out after 8000ms"),{name:"AbortError"}));await flush()
 expect(aborted).toEqual([1,2,3])
 expect(phases.filter(p=>p.stage==="invalidate"&&p.reason==="report_failed")).toHaveLength(1)
 expect(f.subscribers.size).toBe(0);expect(f.controller.snapshot().owner).toBe(null)
 expect(f.order.filter(x=>x==="release")).toHaveLength(1)
 expect(f.controller.frame(f.frame(3000))).toBe(false)
 f.setDoc({...config(2),session_id:"replacement-session"});await f.controller.poll();await flush()
 expect(new URL(paths.at(-1)!,"http://local").searchParams.get("client_session")).not.toBe(firstSession)
 expect(f.controller.snapshot().revision).toBe(2);expect(f.subscribers.size).toBe(1)
 const recovered=f.controller.snapshot()
 pending[3].resolve({accepted:true,id:accepted[3]});await flush()
 expect(f.controller.snapshot().revision).toBe(2);expect(f.subscribers.size).toBe(1)
 expect(f.order.filter(x=>x==="release")).toHaveLength(1)
 // Current implementation counts this historical transport receipt, but it
 // cannot revive old authority or restore its old frame into admission.
 expect(f.controller.snapshot().submitted).toBe(recovered.submitted+1)
 expect(f.controller.snapshot().rejected).toBe(beforeFailure.rejected+3)
 f.setNow(3500);await f.controller.tap("file",3500)
 expect(f.controller.frame(f.frame(3500))).toBe(true);await flush()
 expect(reportIndex).toBe(5)
 await f.controller.stopAndDrain()
})

test("real controller report roundtrip connects its exact frame to generic timing",async()=>{
 realityTiming.clear();const f=fixture(()=>"timing-account");let client=""
 const request=f.deps.request;f.deps.request=async(path,method,body,signal)=>{
   if(method==="GET")client=new URL(path,"http://local").searchParams.get("client_session")!
   return request(path,method,body,signal)
 }
 f.setResponse(async body=>{
   if(!body.frame)return {}
   f.setNow(1100)
   return {accepted:true,id:body.frame.id,timing:{schema:"aios.reality-timing/v1",clock_id:"node",node_received_ms:5000,hub_clock_id:"hub",hub_received_ms:4000,source:body.frame.source,frame_id:body.frame.id}}
 })
 f.controller.start();await flush();await f.controller.tap("file",1000);f.controller.frame(f.frame(1000));await flush()
 const frame=f.reports.find(x=>x.frame).frame
 realityTiming.received("timing-account",{schema:"aios.reality-delivery/v0",event_id:"call",experience:"demo",subscription:{id:"sub",version:1},
 timing:{schema:"aios.reality-timing/v1",clock_id:"node",node_received_ms:5000,node_dispatch_ms:5100,hub_clock_id:"hub",hub_received_ms:4000,hub_dispatch_ms:4100,frame_id:frame.id,source:frame.source,
 source_scope:{lease_id:"lease",client_session:client}}},"lease",1400)
 const row=realityTiming.snapshot("timing-account")[0]
 expect(row.inputToReceiptMs).toBe(400);expect(row.inputToDispatchMs).not.toBeNull()
 await f.controller.stopAndDrain();realityTiming.clear()
})

test("unrelated local compute admission does not suspend cloud input forwarding",async()=>{
 const f=fixture();f.setDoc({...config(),conditions:[],input_only:true});f.setCompute(false)
 f.controller.start();await flush();expect(f.controller.frame(f.frame(1000))).toBe(true);await flush()
 expect(f.reports.filter(x=>x.result)).toHaveLength(1);expect(f.order).not.toContain("score")
 await f.controller.stopAndDrain()
})

test("audio-only uses existing ACK and Bus without camera or singleton; revoke stops only audio",async()=>{
 const f=fixture(),ack=deferred<any>();f.setDoc({...config(),conditions:[],audio_input:{enabled:true,format:"pcm_s16le",sample_rate:16000,channels:1,packet_ms:500}})
 f.setResponse(b=>b.kind==="configured"?ack.promise:Promise.resolve({accepted:true,id:b.audio?.id}))
 f.controller.start();await flush();expect(f.subscribers.size).toBe(0);expect(f.order.includes("configure:undefined")).toBe(false)
 ack.resolve({});await flush();expect(f.subscribers.size).toBe(1);expect([...f.subscribers.values()][0].video).toBeUndefined();expect([...f.subscribers.values()][0].audio).toBeDefined();expect(f.controller.snapshot().owner).toBe(null)
 f.setNow(1500);[...f.subscribers.values()][0].audio!.pcm(new Uint8Array(16000),1000,1500);await flush();expect(f.reports.filter(x=>x.kind==="audio")).toHaveLength(1);expect(f.reports.find(x=>x.kind==="audio").audio.end_ms).toBe(1500)
 f.setDoc({...config(2),conditions:[],enabled:false});await f.controller.poll();expect(f.subscribers.size).toBe(0);await f.controller.stopAndDrain()
})
test("audio and scored visual inputs share Bus but voice compute gate does not stop audio",async()=>{
 const f=fixture();f.setDoc({...config(),audio_input:{enabled:true,format:"pcm_s16le",sample_rate:16000,channels:1,packet_ms:100}})
 f.setResponse(async b=>({accepted:true,id:b.audio?.id}));f.controller.start();await flush();expect(f.subscribers.size).toBe(2)
 f.setCompute(false);f.setNow(1100);[...f.subscribers.values()].find(x=>x.audio)!.audio!.pcm(new Uint8Array(3200),1000,1100);await flush()
 expect(f.reports.filter(x=>x.kind==="audio")).toHaveLength(1);expect([...f.subscribers.values()].some(x=>x.video)).toBe(true);await f.controller.stopAndDrain();expect(f.subscribers.size).toBe(0)
})
