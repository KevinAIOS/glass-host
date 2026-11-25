import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"
import {FrameNotificationGate} from "./frame-notification"
import {PhoneRealtimeController} from "./realtime-phone"

const source=readFileSync(new URL("./host.ts",import.meta.url),"utf8")
const ast=ts.createSourceFile("host.ts",source,ts.ScriptTarget.Latest,true)
function nativeFactory(bindings:Record<string,unknown>) {
 const node=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="layer2Native")!
 const js=ts.transpileModule(node.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
 return new Function(...Object.keys(bindings),js+";return layer2Native();")(...Object.values(bindings))
}
function fixture() {
 const calls:string[]=[],sdk={layer2Status:async()=>({available:true}),layer2SetConditions:async()=>{},
 layer2StageFile:async(uri:string)=>{calls.push("native:"+uri);return 7},layer2Score:async()=>[],layer2Release:async()=>{calls.push("release")}}
 let x3Allowed=true,metaAllowed=true
 const value=nativeFactory({Platform:{OS:"android"},BluetoothSdk:sdk,fs:{cacheDirectory:"file:///cache/",documentDirectory:"file:///files/"},
 PERCEPTION_CAMERA_OWNER:"aios.perception.bus",failure:(code:string)=>Error(code),
 phonePhotoCoordinator:{withX3PerceptionFile:async(uri:string,owner:string,read:()=>Promise<unknown>)=>{
  calls.push("x3:"+owner);if(!x3Allowed)throw Error("OPERATION_CANCELLED");const result=await read();if(!x3Allowed)throw Error("OPERATION_CANCELLED");return result}},
 withMetaPerceptionFile:async(_uri:string,read:()=>Promise<unknown>)=>{calls.push("meta");if(!metaAllowed)throw Error("OPERATION_CANCELLED");return read()},
 })
 return {value,calls,sdk,denyX3:()=>{x3Allowed=false},denyMeta:()=>{metaAllowed=false}}
}
test("actual Host native port keeps X3 staged reads inside existing camera-owner lease",async()=>{
 const f=fixture();expect(await f.value.stageFile("file:///cache/aios-x3-look/frame.jpg")).toBe(7)
 expect(f.calls).toEqual(["x3:aios.perception.bus","native:file:///cache/aios-x3-look/frame.jpg"])
 f.denyX3();await expect(f.value.stageFile("file:///cache/aios-x3-look/old.jpg")).rejects.toThrow("OPERATION_CANCELLED")
 expect(f.calls.filter(x=>x.startsWith("native:"))).toHaveLength(1)
})
test("actual Host Meta staged read retains transient lease; arbitrary file path rejected",async()=>{
 const f=fixture();expect(await f.value.stageFile("file:///files/aios-media/assets/frame.jpg")).toBe(7)
 expect(f.calls).toEqual(["meta","native:file:///files/aios-media/assets/frame.jpg"])
 f.denyMeta();await expect(f.value.stageFile("file:///files/aios-media/assets/old.jpg")).rejects.toThrow("OPERATION_CANCELLED")
 await expect(f.value.stageFile("file:///cache/unowned.jpg")).rejects.toThrow("INVALID_CAPTURE")
 expect(f.calls.filter(x=>x.startsWith("native:"))).toHaveLength(1)
})
test("actual Host release waits for asynchronous native completion",async()=>{
 const f=fixture();let finish!:()=>void,done=false;f.sdk.layer2Release=()=>new Promise<void>(resolve=>{finish=resolve})
 const stop=f.value.release().then(()=>{done=true});await Promise.resolve();expect(done).toBe(false)
 finish();await stop;expect(done).toBe(true)
})
function hostAdmission(speech: () => {speaking: boolean}) {
 let object:ts.ObjectLiteralExpression|undefined
 const walk=(node:ts.Node)=>{if(ts.isNewExpression(node)&&node.expression.getText(ast)==="PhoneRealtimeController")object=node.arguments![0] as ts.ObjectLiteralExpression;ts.forEachChild(node,walk)};walk(ast)
 const property=object!.properties.find(p=>p.name?.getText(ast)==="canCompute")!
 const js=ts.transpileModule(`return {${property.getText(ast)}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
 return new Function(js).call({bus:{speech},device:{voiceActive:()=>true}}).canCompute
}
test("actual Host keeps vision admission open through speech changes",()=>{
 let speaking=false
 const admission=hostAdmission(()=>({speaking}))
 expect(admission()).toBe(true);speaking=true;expect(admission()).toBe(true);speaking=false;expect(admission()).toBe(true)
})

test("Host speech onset during score preserves its report and admits subsequent speaking frames",async()=>{
 let speaking=false,now=1000,stage=0,finish!:(v:any)=>void
 const reports:any[]=[],errors:unknown[]=[]
 let first=true
 const native={status:async()=>({available:true}),setConditions:async()=>{},stageFile:async()=>++stage,
  score:async()=>{if(first){first=false;return new Promise(resolve=>{finish=resolve})}return [{key:"bottle",z:4,raw:.1}]},release:async()=>{}}
 const doc={protocol:"aios.realtime-node/v0",node_id:"phone",session_id:"session",revision:1,lease_id:"lease",enabled:true,fps:2,
  conditions:[{id:"bottle",version:1,text:"bottle visible",output:"final",implementation:{kind:"mobileclip.phrases-z/v0",phrases_en:["a bottle"],threshold_z:3.5}}]}
 const c=new PhoneRealtimeController({native:native as any,legacy:()=>({start(){},stop(){},stopAndDrain:async()=>{}} as any),
  request:async(_p,m,b:any)=>{if(m==="GET")return doc;reports.push(b);return {accepted:true,id:b?.frame?.id}},lease:async()=>({lease_id:"lease"}),
  bus:{subscribe:()=>()=>{},unsubscribe(){}},deviceKey:()=>"device",canCompute:hostAdmission(()=>({speaking})),maxFps:()=>2,now:()=>now,
  timers:{setInterval:()=>1,clearInterval(){}},log(){},error:e=>errors.push(e)})
 const flush=async()=>{for(let i=0;i<100;i++)await Promise.resolve()}
 const frame=()=>({data:"QUJD",mimeType:"image/jpeg" as const,monotonicMs:now})
 c.start();await flush();await c.tap("file",now);expect(c.frame(frame())).toBe(true);await flush()
 speaking=true;finish([{key:"bottle",z:4,raw:.1}]);await flush()
 for(let i=0;i<2;i++){now+=500;await c.tap("file",now);expect(c.frame(frame())).toBe(true);await flush()}
 expect(reports.filter(x=>x.result)).toHaveLength(3);expect(stage).toBe(3);expect(errors).toEqual([])
 await c.stopAndDrain()
})

test("actual Host bindings invalidate same-device reconnect/account/source and unsubscribe on stop",()=>{
 const hostClass=ast.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==="PerceptionHost") as ts.ClassDeclaration
 const methods=hostClass.members.filter(n=>ts.isMethodDeclaration(n)&&["start","stop"].includes(n.name.getText(ast)))
 const js=ts.transpileModule(`return {${methods.map(m=>m.getText(ast)).join(",")}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
 let connection="connected",invalidations=0,stops=0,timingClears=0
 const deviceListeners=new Set<()=>void>(),accountListeners=new Set<()=>void>(),sourceListeners=new Set<()=>void>()
 const subscribe=(listeners:Set<()=>void>)=>(fn:()=>void)=>{listeners.add(fn);return()=>listeners.delete(fn)}
 const bindings={FrameNotificationGate,metaNative:null,realityTiming:{clear:()=>{timingClears++}},hostPlatform:{getSnapshot:()=>({device:{profile:"aios.device.rayneo-x3-pro",id:"same-device"},connection:{state:connection}}),subscribe:subscribe(deviceListeners)},
 onSessionChange:subscribe(accountListeners),subscribeHubSource:subscribe(sourceListeners),startSignalProviders:()=>()=>{},now:()=>0,onPhoneState:()=>{}}
 const methodsObject=new Function(...Object.keys(bindings),js)(...Object.values(bindings))
 const target={...methodsObject,started:false,hub:{},bus:{resetFrameNotifications(){}},frames:{tap:null},miniapps:{start(){},close(){}},experiences:{start(){},stop(){}},uplink:{start(){},close(){}},
 layer2:{start(){},stop(){stops++},tap(){},invalidate:()=>{invalidations++;return Promise.resolve()}},report:()=>{}}
 target.start();expect(deviceListeners.size).toBe(1)
 for(const fn of deviceListeners)fn();expect(invalidations).toBe(0)
 connection="disconnected";for(const fn of deviceListeners)fn()
 connection="connected";for(const fn of deviceListeners)fn()
 expect(invalidations).toBe(2)
 for(const fn of accountListeners)fn();for(const fn of sourceListeners)fn();expect(invalidations).toBe(4);expect(timingClears).toBe(2)
 target.stop();expect(stops).toBe(1);expect(deviceListeners.size+accountListeners.size+sourceListeners.size).toBe(0)
})
