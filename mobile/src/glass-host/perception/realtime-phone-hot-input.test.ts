import {expect, test} from "bun:test"
import {PerceptionBus, type PerceptionFrame} from "./bus"
import {PhoneRealtimeController} from "./realtime-phone"

const flush = async () => {for (let i = 0; i < 100; i++) await Promise.resolve()}
const deferred = <T>() => {let resolve!: (v:T)=>void, reject!: (e:unknown)=>void;const promise=new Promise<T>((r,j)=>{resolve=r;reject=j});return {promise,resolve,reject}}
const config = (revision=0) => ({protocol:"aios.realtime-node/v0",node_id:"phone",session_id:"session",revision,lease_id:"lease",enabled:true,input_only:true,fps:2,conditions:[]})
function fixture() {
 let now=1000,doc=config(),device:string|null="meta-device",tick=()=>{},stage=0
 let read=async()=>doc
 let reply:(body:any)=>Promise<any>=async()=>({accepted:true})
 const demands:boolean[]=[],reports:any[]=[],errors:unknown[]=[],captures=deferred<PerceptionFrame>()
 const native={status:async()=>({available:true,version:"v1"}),setConditions:async()=>{},stageFile:async()=>++stage,score:async()=>[],release:async()=>{}}
 const bus=new PerceptionBus({now:()=>now,capture:()=>captures.promise,microphone:()=>{},error:e=>errors.push(e),videoWanted:w=>demands.push(w),timer:{setTimeout:()=>1,clearTimeout:()=>{}}})
 const controller=new PhoneRealtimeController({native,legacy:()=>({start(){},stop(){},async stopAndDrain(){},async tap(){},snapshot:()=>({}),traceLoadState:()=>({active:false,conditions:0})}) as any,
  bus,lease:async()=>({lease_id:"lease"}),deviceKey:()=>device,canCompute:()=>true,maxFps:()=>24,now:()=>now,
  request:async(_path,method,body)=>{if(method==="GET")return read();reports.push(body);return reply(body)},
  timers:{setInterval:fn=>{tick=fn;return 1},clearInterval:()=>{}},log:()=>{},error:e=>errors.push(e)})
 return {controller,bus,demands,reports,errors,captures,tick:()=>tick(),setRead:(v:typeof read)=>{read=v},setNow:(v:number)=>{now=v},setDoc:(v:typeof doc)=>{doc=v},setReply:(v:typeof reply)=>{reply=v},setDevice:(v:string|null)=>{device=v},stageCount:()=>stage}
}

test("same-source revision during pending capture keeps real Bus camera demand without admitting old work",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush();expect(f.demands).toEqual([true])
 const capture=f.bus.tick();await flush()
 await f.controller.tap("old-frame",1000)
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush()
 expect(f.demands).toEqual([true]);expect(f.bus.wantsVideo()).toBe(true)
 await f.controller.tap("while-updating",1000);expect(f.stageCount()).toBe(0)
 expect(f.controller.frame({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000})).toBe(false)
 f.captures.resolve({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000});await capture
 expect(f.reports.filter(r=>r.result)).toHaveLength(0)
 ack.resolve({});await update
 expect(f.demands).toEqual([true])
 await f.controller.stopAndDrain();expect(f.demands).toEqual([true,false])
})

test("pending hot ACK cannot keep the physical input beyond the previous approval deadline",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();expect(f.demands).toEqual([true])
 f.setNow(11000);f.tick();await flush();expect(f.demands).toEqual([true,false])
 ack.resolve({});await update;expect(f.demands).toEqual([true,false,true])
 await f.controller.stopAndDrain()
})

test("explicit disable drops camera demand immediately even while its ACK is pending",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc({...config(1),enabled:false});const update=f.controller.poll();await flush()
 expect(f.demands).toEqual([true,false]);ack.resolve({});await update;expect(f.bus.wantsVideo()).toBe(false)
 await f.controller.stopAndDrain()
})

test("configured ACK conflict releases retained camera demand",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();expect(f.demands).toEqual([true])
 ack.reject(Object.assign(new Error("superseded"),{status:409}));await update
 expect(f.demands).toEqual([true,false]);expect(f.bus.wantsVideo()).toBe(false);await f.controller.stopAndDrain()
})

test("device invalidation during hot ACK releases input and late ACK cannot restore it",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();expect(f.demands).toEqual([true])
 f.setDevice(null);await f.controller.invalidate();ack.resolve({});await update
 expect(f.demands).toEqual([true,false]);expect(f.bus.wantsVideo()).toBe(false);await f.controller.stopAndDrain()
})


test("empty non-input revision releases the source without waiting for ACK",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc({...config(1),input_only:false});const update=f.controller.poll();await flush()
 expect(f.demands).toEqual([true,false]);ack.resolve({});await update;expect(f.bus.wantsVideo()).toBe(false)
 await f.controller.stopAndDrain()
})

test("already expired approval cannot retain input during a hot update",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush();f.setNow(11000)
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();expect(f.demands).toEqual([true,false])
 ack.resolve({});await update;expect(f.demands).toEqual([true,false,true]);await f.controller.stopAndDrain()
})

test("stop during hot ACK releases retained input and late success does not reopen it",async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();expect(f.demands).toEqual([true])
 await f.controller.stopAndDrain();ack.resolve({});await update
 expect(f.demands).toEqual([true,false]);expect(f.bus.wantsVideo()).toBe(false)
})


test("report conflict refresh keeps real Bus input only within the original approval",async()=>{
 const f=fixture(),ack=deferred<any>(),report=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.result?report.promise:b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 await f.controller.tap("frame",1000);expect(f.controller.frame({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000})).toBe(true);await flush()
 f.setDoc(config(1));f.setNow(2000);report.reject(Object.assign(new Error("revision changed"),{status:409}));await flush()
 expect(f.demands).toEqual([true]);expect(f.controller.frame({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000})).toBe(false)
 await f.controller.tap("blocked",2000);expect(f.stageCount()).toBe(0)
 f.setNow(11000);f.tick();await flush();expect(f.demands).toEqual([true,false])
 ack.resolve({});await flush();expect(f.demands).toEqual([true,false,true]);await f.controller.stopAndDrain()
})


for (const outcome of ["failure", "disabled", "device-change"] as const) test(`report conflict followed by ${outcome} releases retained input`,async()=>{
 const f=fixture(),report=deferred<any>(),get=deferred<ReturnType<typeof config>>();f.controller.start();await flush()
 f.setReply(b=>b.result?report.promise:Promise.resolve({}))
 await f.controller.tap("frame",1000);expect(f.controller.frame({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000})).toBe(true);await flush()
 f.setRead(()=>get.promise);report.reject(Object.assign(new Error("conflict"),{status:409}));await flush()
 expect(f.demands).toEqual([true]);await f.controller.tap("blocked",2000);expect(f.stageCount()).toBe(0)
 if(outcome==="failure")get.reject(Object.assign(new Error("forbidden"),{status:403}))
 else if(outcome==="disabled")get.resolve({...config(1),enabled:false})
 else {f.setDevice(null);await f.controller.invalidate();get.resolve(config(1))}
 await flush();expect(f.demands).toEqual([true,false]);expect(f.bus.wantsVideo()).toBe(false)
 await f.controller.stopAndDrain()
})

const refreshableConflict = () => Object.assign(new Error("superseded input remains authorized"), {status:409,code:"NODE_CONFIG_SUPERSEDED_INPUT_VALID"})
test("verified update race keeps physical input, blocks old reports, and immediately obtains next ACK", async()=>{
 const f=fixture(),ack=deferred<any>(),next=deferred<ReturnType<typeof config>>()
 f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush()
 f.setRead(()=>next.promise);ack.reject(refreshableConflict());await update;await flush()
 expect(f.demands).toEqual([true]);expect(f.controller.frame({data:"QUJD",mimeType:"image/jpeg",monotonicMs:1000})).toBe(false)
 expect(f.reports.filter(r=>r.result)).toHaveLength(0)
 next.resolve(config(2));await flush()
 expect(f.controller.snapshot().revision).toBe(2);expect(f.demands).toEqual([true])
 await f.controller.stopAndDrain();expect(f.demands).toEqual([true,false])
})
for(const outcome of ["disabled","expired","forbidden","device-change","stop"] as const)test(`verified update race cannot outlive ${outcome}`,async()=>{
 const f=fixture(),ack=deferred<any>(),next=deferred<ReturnType<typeof config>>()
 f.controller.start();await flush();f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();f.setRead(()=>next.promise)
 ack.reject(refreshableConflict());await update;await flush();expect(f.demands).toEqual([true])
 if(outcome==="expired"){f.setNow(11000);f.tick();await flush()}
 else if(outcome==="stop")await f.controller.stopAndDrain()
 else if(outcome==="device-change"){f.setDevice(null);await f.controller.invalidate()}
 else if(outcome==="forbidden")next.reject(Object.assign(new Error("forbidden"),{status:403}))
 else next.resolve({...config(2),enabled:false})
 await flush();expect(f.bus.wantsVideo()).toBe(false)
 if(["expired","stop","device-change"].includes(outcome)){await f.controller.stopAndDrain();next.resolve(config(2));await flush();expect(f.bus.wantsVideo()).toBe(false)}
 expect(f.reports.filter(r=>r.result)).toHaveLength(0);await f.controller.stopAndDrain()
})
for(const code of ["NODE_CONFIG_STALE","SUBSCRIPTIONS_CHANGED","SOURCE_LEASE_CHANGED","SOURCE_REPLACED","UNKNOWN"])test(`unverified configured conflict ${code} closes input`,async()=>{
 const f=fixture(),ack=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.kind==="configured"&&b.configuration.revision===1?ack.promise:Promise.resolve({}));f.setDoc(config(1))
 const update=f.controller.poll();await flush();ack.reject(Object.assign(new Error(code),{status:409,code}));await update
 expect(f.demands).toEqual([true,false]);await f.controller.stopAndDrain()
})

test("repeated verified conflicts never renew the original capture deadline",async()=>{
 const f=fixture(),ack1=deferred<any>(),ack2=deferred<any>();f.controller.start();await flush()
 f.setReply(b=>b.configuration.revision===1?ack1.promise:b.configuration.revision===2?ack2.promise:Promise.resolve({}))
 f.setDoc(config(1));const update=f.controller.poll();await flush();f.setNow(8000);f.setDoc(config(2));ack1.reject(refreshableConflict());await update;await flush()
 expect(f.demands).toEqual([true]);f.setNow(11000);f.tick();await flush();expect(f.demands).toEqual([true,false])
 await f.controller.stopAndDrain();ack2.reject(refreshableConflict());await flush();expect(f.demands).toEqual([true,false])
})
test("verified conflict without prior acknowledged input cannot open the camera",async()=>{
 const f=fixture();f.setReply(async()=>{throw refreshableConflict()});f.controller.start();await flush()
 expect(f.demands).toEqual([]);expect(f.bus.wantsVideo()).toBe(false);await f.controller.stopAndDrain()
})
