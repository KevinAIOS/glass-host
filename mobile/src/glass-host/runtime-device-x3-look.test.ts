import {URL} from "node:url"
import {expect,test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"
import {GLASS_LOOK_TIMING} from "../../../aios/packages/glass-contract/src/look-timing"
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve()}
function deferred<T>() {let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done});return {promise,resolve}}
type Photo={requestId:string;photoUrl:string;size:number;deviceId:string;captureLowerBoundMs:number}
function fixture() {
  let time=100,selected=true,token:object|null={},nativeId="native-uuid",granted=true,connected=true,nextId=0
  let audioConfigured=false,audioVerified=false
  const timers=new Map<number,()=>void>(),leases=new Set<string>(),calls:string[]=[]
  const diagnostics: Array<{event:string; fields:Record<string,unknown>}> = []
  let captureWait:Promise<void>|undefined,readWait:Promise<void>|undefined,readFailure=false,captureAge=0
  const source=ts.createSourceFile("bridge.ts",readFileSync(new URL("./runtime-device-bridge.ts",import.meta.url),"utf8"),ts.ScriptTarget.Latest,true)
  const body=source.statements.filter(node=>!ts.isImportDeclaration(node)).map(node=>node.getText(source)).join("\n").replace("export class RuntimeDeviceBridge","class RuntimeDeviceBridge")
  const compiled=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText
  const bindings={GLASS_LOOK_TIMING,performance:{now:()=>time},isAiosPaused:()=>false,isX3Selected:()=>selected,isMetaSelected:()=>false,
    mediaId:()=>`req-${++nextId}`,BgTimer:{setTimeout:(fn:()=>void)=>{const id=++nextId;timers.set(id,fn);return id},clearTimeout:(id:number)=>timers.delete(id)},
    hostPlatform:{getSnapshot:()=>({device:{id:"x3-public-bleid",profile:"aios.device.rayneo-x3-pro"},connection:{state:connected?"connected":"disconnected"},permissions:[{id:"aios.permission.camera",scope:"host",state:granted?"granted":"denied"}]})},
    x3Audio:{verified:()=>audioConfigured && audioVerified,configured:()=>audioConfigured},
    x3Host:{controller:{identity:()=>token,snapshot:()=>token?{device:{id:nativeId,name:"X3"},capabilities:{camera:true}}:null}},
    phonePhotoCoordinator:{
      takePerceptionFrame:async(_owner:string,request:string,_signal:AbortSignal):Promise<Photo>=>{
        calls.push("capture");await captureWait;leases.add(request)
        return {requestId:request,photoUrl:`cache:${request}`,size:12,deviceId:nativeId,captureLowerBoundMs:time-captureAge}
      },
      withX3PerceptionFile:async(_uri:string,_owner:string,read:()=>Promise<string>)=>{calls.push("pin-read");return read()},
      hasX3PerceptionFrame:(id:string)=>leases.has(id),
      discardX3PerceptionFrame:async(id:string)=>{calls.push("discard");leases.delete(id)},
    },
    fs:{EncodingType:{Base64:"base64"},readAsStringAsync:async()=>{calls.push("read");await readWait;if(readFailure)throw Error("read failed");return "jpeg-base64"}},
    console:{info:(event:string,fields:Record<string,unknown>)=>{diagnostics.push({event,fields})}},
  }
  const BridgeClass=new Function(...Object.keys(bindings),compiled+";return RuntimeDeviceBridge")(...Object.values(bindings))
  // Exercise actual capability/look methods without starting sockets, Bus, native audio or devices.
  const bridge=Object.create(BridgeClass.prototype)
  Object.assign(bridge,{suspended:false,epoch:1,credentials:{token:"isolated"},captureBusy:false})
  return {bridge,calls,leases,timers,diagnostics,setTime:(value:number)=>{time=value},setAge:(age:number)=>{captureAge=age},
    waitCapture:(promise:Promise<void>)=>{captureWait=promise},waitRead:(promise:Promise<void>)=>{readWait=promise},
    failRead:()=>{readFailure=true},deny:()=>{granted=false},disconnect:()=>{connected=false;token=null},
    reconnect:()=>{token={}},routeAway:()=>{selected=false},changeNative:()=>{nativeId="different-uuid"},
    expire:()=>{for(const fn of [...timers.values()])fn()},
    audio:(configured:boolean,verified=false)=>{audioConfigured=configured;audioVerified=verified},}
}
test("X3 capabilities require host grant and expose native UUID with unsupported I/O false",async()=>{
  const s=fixture(),caps=await s.bridge.capabilities()
  expect(caps).toMatchObject({deviceId:"native-uuid",connected:true,camera:true,microphone:false,speaker:false,display:false,simultaneousAudioVideo:false,fullDuplex:false,inputDeviceVerified:false})
  expect(s.calls).toEqual([]);s.deny();expect((await s.bridge.capabilities()).camera).toBe(false)
  s.disconnect();expect(await s.bridge.capabilities()).toMatchObject({connected:false,camera:false,deviceId:""})
})
test("X3 look returns fresh one-shot bytes and unlinks without Bus/Meta/HFP/audio",async()=>{
  const s=fixture(),result=await s.bridge.look()
  expect(result).toMatchObject({data:"jpeg-base64",deviceId:"native-uuid",mimeType:"image/jpeg",hearingPaused:false,monotonicMs:100})
  expect(s.calls).toEqual(["capture","pin-read","read","discard"])
  expect(s.leases.size).toBe(0);expect(s.bridge.captureBusy).toBe(false);expect(s.timers.size).toBe(0)
})
test("X3 concurrent capability requires the bound audio configuration but never fabricates verified PCM",async()=>{
  const s=fixture()
  s.audio(true)
  expect(await s.bridge.capabilities()).toMatchObject({camera:true,simultaneousAudioVideo:true,microphone:false,inputDeviceVerified:false})
  expect(s.calls).toEqual([])
  s.audio(true,true)
  expect(await s.bridge.capabilities()).toMatchObject({simultaneousAudioVideo:true,microphone:true,inputDeviceVerified:true})
  s.audio(false)
  expect(await s.bridge.capabilities()).toMatchObject({simultaneousAudioVideo:false,microphone:false})
  s.audio(true,true);s.deny()
  expect(await s.bridge.capabilities()).toMatchObject({camera:false,simultaneousAudioVideo:false})
  s.disconnect()
  expect(await s.bridge.capabilities()).toMatchObject({connected:false,camera:false,simultaneousAudioVideo:false})
})
test("denied permission prevents capture",async()=>{
  const s=fixture();s.deny()
  await expect(s.bridge.look()).rejects.toThrow("眼镜相机未连接或未授权")
  expect(s.calls).toEqual([])
})
test("freshness rejects any pre-request photo, future and missing provenance and cleans",async()=>{
  for(const age of [1,1001,-1,Number.NaN]){
    const s=fixture();s.setAge(age)
    await expect(s.bridge.look()).rejects.toThrow("LOOK_STALE_FRAME")
    expect(s.diagnostics).toContainEqual({event:"AIOS_X3_LOOK_FAILURE",fields:{request_id:"req-3",stage:"capture_validation",elapsed_ms:0,code:"LOOK_STALE_FRAME"}})
    expect(s.calls).toEqual(["capture","discard"]);expect(s.leases.size).toBe(0)
  }
})
test("read failure cleans the temporary frame",async()=>{
  const s=fixture();s.failRead()
  await expect(s.bridge.look()).rejects.toThrow("read failed")
  expect(s.diagnostics[0]?.fields).toMatchObject({stage:"file_read",code:"UNCLASSIFIED_ERROR"})
  expect(s.calls.at(-1)).toBe("discard");expect(s.leases.size).toBe(0)
})
test("busy gate prevents concurrent capture and cancellation clears it",async()=>{
  const s=fixture(),pending=deferred<void>(),abort=new AbortController();s.waitCapture(pending.promise)
  const result=s.bridge.look(abort.signal).catch((error:Error)=>error.message);await flush()
  await expect(s.bridge.look()).rejects.toThrow("CAMERA_BUSY")
  abort.abort();expect(await result).toBe("OPERATION_CANCELLED")
  pending.resolve();await flush();expect(s.leases.size).toBe(0);expect(s.calls).toEqual(["capture","discard"])
  expect(s.bridge.captureBusy).toBe(false)
})
test("deadline returns without waiting for late capture and late frame is discarded",async()=>{
  const s=fixture(),pending=deferred<void>();s.waitCapture(pending.promise)
  const result=s.bridge.look(undefined,10).catch((error:Error)=>error.message);await flush();s.expire()
  expect(await result).toBe("LOOK_WORK_DEADLINE");expect(s.bridge.captureBusy).toBe(false)
  pending.resolve();await flush();expect(s.calls).toEqual(["capture","discard"]);expect(s.leases.size).toBe(0)
})
test("same-device reconnect, route switch and permission revocation during read reject delivery",async()=>{
  for(const action of ["reconnect","routeAway","deny"] as const){
    const s=fixture(),pending=deferred<void>();s.waitRead(pending.promise)
    const result=s.bridge.look().catch((error:Error)=>error.message);await flush();s[action]();pending.resolve()
    const error=await result
    expect(typeof error).toBe("string");expect(s.calls.at(-1)).toBe("discard");expect(s.leases.size).toBe(0)
  }
})
test("read and postflight count against the bounded X3 one-shot deadline",async()=>{
  const s=fixture(),pending=deferred<void>();s.waitRead(pending.promise)
  const result=s.bridge.look().catch((error:Error)=>error.message);await flush();s.setTime(10101);pending.resolve()
  expect(await result).toBe("LOOK_STALE_FRAME");expect(s.leases.size).toBe(0)
})
test("current-request photo survives observed BLE delay without falsifying capture time",async()=>{
  const s=fixture(),pending=deferred<void>();s.waitRead(pending.promise)
  const result=s.bridge.look();await flush();s.setTime(6495);pending.resolve()
  const photo=await result
  expect(photo.monotonicMs).toBe(100)
  expect(photo.lookTiming.frame_age_ms).toBe(6395)
  expect(photo.hearingPaused).toBe(false)
  expect(s.leases.size).toBe(0)
})
