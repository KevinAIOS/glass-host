import {URL} from "node:url"
import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"

function deferred<T>() {let resolve!: (value:T)=>void;const promise=new Promise<T>(done=>{resolve=done});return {promise,resolve}}
function fixture() {
  const calls:string[]=[],released:string[]=[]
  let selected=true,token:object|null={}
  const parsed=ts.createSourceFile("coordinator.ts",readFileSync(new URL("./routed-photo-coordinator.ts",import.meta.url),"utf8"),ts.ScriptTarget.Latest,true)
  const body=parsed.statements.filter(node=>!ts.isImportDeclaration(node)&&!ts.isExportDeclaration(node)).map(node=>node.getText(parsed)).join("\n")
  const code=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace(/^export /gm,"")
  class Base {async takePhoto(){calls.push("mentra-photo")} async cancelForApp(){calls.push("mentra-cancel")} async warmUpCamera(){calls.push("mentra-warmup")}}
  const Coordinator=new Function("PhonePhotoCoordinator","isMetaSelected","isX3Selected","mediaId","cancelMetaPhoto",code+";return RoutedPhotoCoordinator")(Base,()=>false,()=>selected,()=>"generated-id",async()=>{calls.push("meta-cancel")})
  const coordinator=new Coordinator()
  const photo=(owner:string,request:string)=>({owner,request,uri:`cache:${request}`,bytes:12,width:3,height:2,
    source:"native_photo" as const,device_id:"x3",sdk_version:"v1",mime_type:"image/jpeg" as const,
    elapsed_ms:2,frame_age_ms:2,captureLowerBoundMs:10,capturedElapsedNs:"123",
    release:async()=>{released.push(request)}})
  const provider={identity:()=>token,
    look:async(owner:string,request:string,_signal?:AbortSignal)=>{calls.push("look");return photo(owner,request)},
    capture:async(owner:string,request:string,_signal?:AbortSignal)=>{calls.push("capture");return {...photo(owner,request),id:request,request_key:request,created_at:0,expires_at:999,deleted:false}},
  }
  return {coordinator,provider,photo,calls,released,reconnect:()=>{token={}},disconnect:()=>{token=null},switchRoute:()=>{selected=false}}
}

test("X3 provider is required, unsupported tuning never falls through",async()=>{
  const s=fixture()
  await expect(s.coordinator.takePhoto("owner",{})).rejects.toThrow("X3_PHOTO_NOT_CONNECTED")
  await s.coordinator.setX3PhotoProvider(s.provider)
  for (const opts of [{size:"high"},{size:"low"},{mode:"text"},{sound:false},{saveToGallery:true},
    {transferMethod:"direct"},{compress:"low"},{exposureTimeNs:1},{iso:null},{zsl:false},{uploadUrl:"x"}])
    await expect(s.coordinator.takePhoto("owner",opts)).rejects.toThrow("UNSUPPORTED_OPERATION")
  await expect(s.coordinator.warmUpCamera("owner",{})).rejects.toThrow("X3_WARMUP_UNSUPPORTED")
  expect(s.calls).toEqual([])
})
test("explicit capture preserves owner/request and maps MediaStore result",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  const result=await s.coordinator.takePhoto("owner",{clientRequestId:"r",size:"medium",mode:"photo",compress:"none",transferMethod:"auto"})
  expect(result).toMatchObject({photoUrl:"cache:r",requestId:"r",source:"native_photo",deviceId:"x3"})
  expect(s.calls).toEqual(["capture"])
})
test("look lease reads with owner checks and is discarded without gallery writes",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  const result=await s.coordinator.takePerceptionFrame("owner","r")
  expect(s.coordinator.hasX3PerceptionFrame("r","owner")).toBe(true)
  await expect(s.coordinator.withX3PerceptionFile(result.photoUrl,"other",async()=>"bad")).rejects.toThrow("INVALID_CAPTURE")
  expect(await s.coordinator.withX3PerceptionFile(result.photoUrl,"owner",async()=>"jpeg")).toBe("jpeg")
  await expect(s.coordinator.discardX3PerceptionFrame("r","other")).rejects.toThrow("INVALID_CAPTURE")
  await s.coordinator.discardX3PerceptionFrame("r","owner")
  expect(s.released).toEqual(["r"]);expect(s.calls).toEqual(["look"])
})
test("same-device reconnection rejects previous-session file before reading",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  await s.coordinator.takePerceptionFrame("owner","r");s.reconnect()
  let reads=0
  await expect(s.coordinator.withX3PerceptionFile("cache:r","owner",async()=>{reads++;return "jpeg"})).rejects.toThrow("OPERATION_CANCELLED")
  expect(reads).toBe(0)
  await s.coordinator.releaseX3Photos();expect(s.released).toEqual(["r"])
})
test("cancel waits for pinned reader, rejects its result, then deletes exactly once",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  await s.coordinator.takePerceptionFrame("owner","r")
  const read=deferred<string>()
  const result=s.coordinator.withX3PerceptionFile("cache:r","owner",()=>read.promise)
  const rejected=result.then(()=>{throw Error("expected cancellation")},(error:Error)=>{expect(error.message).toBe("OPERATION_CANCELLED")})
  const cancel=s.coordinator.cancelForApp("owner")
  await Promise.resolve();await Promise.resolve()
  expect(s.released).toEqual([])
  read.resolve("jpeg");await rejected;await cancel
  expect(s.released).toEqual(["r"]);expect(s.calls).toEqual(["look"])
})
test("owner cancellation aborts in-flight request and cleans even uncooperative late result",async()=>{
  const s=fixture(),late=deferred<ReturnType<typeof s.photo>>()
  let signal:AbortSignal|undefined
  s.provider.look=async(_o,_r,abort)=>{signal=abort;return late.promise}
  await s.coordinator.setX3PhotoProvider(s.provider)
  const result=s.coordinator.takePerceptionFrame("owner","r")
  const rejected=result.then(()=>{throw Error("expected cancellation")},(error:Error)=>{expect(error.message).toBe("OPERATION_CANCELLED")})
  const cancel=s.coordinator.cancelForApp("owner")
  expect(signal?.aborted).toBe(true)
  late.resolve(s.photo("owner","r"));await rejected;await cancel
  expect(s.released).toEqual(["r"])
})
test("external abort before capture starts no request",async()=>{
  const s=fixture(),abort=new AbortController();await s.coordinator.setX3PhotoProvider(s.provider);abort.abort()
  await expect(s.coordinator.takePerceptionFrame("owner","r",abort.signal)).rejects.toThrow("OPERATION_CANCELLED")
  expect(s.calls).toEqual([])
})
test("per-owner and global lease budget is bounded; stop releases all",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  await s.coordinator.takePerceptionFrame("o0","r0")
  await expect(s.coordinator.takePerceptionFrame("o0","other")).rejects.toThrow("CAMERA_BUSY")
  for(let i=1;i<8;i++) await s.coordinator.takePerceptionFrame(`o${i}`,`r${i}`)
  await expect(s.coordinator.takePerceptionFrame("o8","r8")).rejects.toThrow("CAMERA_BUSY")
  await s.coordinator.setX3PhotoProvider(undefined)
  expect(s.released.length).toBe(8)
  await expect(s.coordinator.takePerceptionFrame("o0","r9")).rejects.toThrow("X3_PHOTO_NOT_CONNECTED")
})
test("route changes during read reject bytes, cleanup remains available after route change",async()=>{
  const s=fixture();await s.coordinator.setX3PhotoProvider(s.provider)
  await s.coordinator.takePerceptionFrame("owner","r")
  await expect(s.coordinator.withX3PerceptionFile("cache:r","owner",async()=>{s.switchRoute();return "jpeg"})).rejects.toThrow("OPERATION_CANCELLED")
  await s.coordinator.cancelForApp("owner")
  expect(s.released).toEqual(["r"])
})

test("failed deletion keeps retired ownership for explicit retry",async()=>{
  const s=fixture();let attempts=0
  s.provider.look=async(owner,request)=>({...s.photo(owner,request),release:async()=>{if(++attempts===1)throw Error("disk busy")}})
  await s.coordinator.setX3PhotoProvider(s.provider)
  await s.coordinator.takePerceptionFrame("owner","r")
  await expect(s.coordinator.discardX3PerceptionFrame("r","owner")).rejects.toThrow("disk busy")
  expect(s.coordinator.hasX3PerceptionFrame("r","owner")).toBe(true)
  await expect(s.coordinator.withX3PerceptionFile("cache:r","owner",async()=>"jpeg")).rejects.toThrow("OPERATION_CANCELLED")
  await s.coordinator.discardX3PerceptionFrame("r","owner")
  expect(attempts).toBe(2);expect(s.coordinator.hasX3PerceptionFrame("r","owner")).toBe(false)
})
test("provider removal cancels pending look and awaits its cleanup",async()=>{
  const s=fixture(),late=deferred<ReturnType<typeof s.photo>>()
  s.provider.look=async()=>late.promise
  await s.coordinator.setX3PhotoProvider(s.provider)
  const result=s.coordinator.takePerceptionFrame("owner","r")
  const rejected=result.then(()=>{throw Error("expected cancellation")},(error:Error)=>expect(error.message).toBe("OPERATION_CANCELLED"))
  const removed=s.coordinator.setX3PhotoProvider(undefined)
  late.resolve(s.photo("owner","r"));await rejected;await removed
  expect(s.released).toEqual(["r"])
  await expect(s.coordinator.takePhoto("owner",{})).rejects.toThrow("X3_PHOTO_NOT_CONNECTED")
})
