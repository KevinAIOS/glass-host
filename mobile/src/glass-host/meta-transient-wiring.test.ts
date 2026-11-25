import {URL} from "node:url"
import {beforeEach, expect, mock, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"
import * as bluetoothTypes from "../../modules/bluetooth-sdk/src/types"
import {MediaStore} from "../../../aios/platform/media-store"
import {GlassFrameSource, TINY_JPEG_BASE64} from "./perception/sources"
import {PerceptionBus} from "./perception/bus"
const owner="aios.perception.bus",root="file:///test/"
let serial=0,saves=0
const values=new Map<string,string>(),files=new Map<string,number>()
const filesystem={documentDirectory:root,cacheDirectory:"file:///cache/",EncodingType:{Base64:"base64"},makeDirectoryAsync:async()=>{},getInfoAsync:async(uri:string)=>({exists:files.has(uri),isDirectory:false,size:files.get(uri)}),moveAsync:async({from,to}:{from:string;to:string})=>{files.set(to,files.get(from)!);files.delete(from)},deleteAsync:async(uri:string)=>{files.delete(uri)},readAsStringAsync:async(uri:string)=>{if(!files.has(uri))throw Error("MISSING_FILE");return TINY_JPEG_BASE64}}
const nativeCapture=mock(async(_owner:string,id:string,mode:string)=>{const uri=`${root}aios-meta-capture/${id}.jpg`;files.set(uri,123);return {uri,bytes:123,width:10,height:10,source:mode==="photo"?"native_photo" as const:"video_frame" as const,device_id:"RB-1",sdk_version:"1.0.0",elapsed_ms:0,frame_age_ms:10,frame_capture_elapsed_ms:-10}})
const store=new MediaStore({load:async()=>null,save:async()=>{saves++},exists:async()=>true,upload:async()=>200,importCapture:async(id,uri)=>{const to=`${root}aios-media/assets/${id}.jpg`;await filesystem.moveAsync({from:uri,to});return to},remove:async id=>{files.delete(`${root}aios-media/assets/${id}.jpg`);files.delete(`${root}aios-meta-capture/${id}.jpg`)}},()=>(++serial).toString(16).padStart(32,"0"))
mock.module("expo-file-system/legacy",()=>filesystem)
mock.module("react-native-mmkv",()=>({createMMKV:()=>({getString:(k:string)=>values.get(k),set:(k:string,v:string)=>values.set(k,v),remove:(k:string)=>values.delete(k)})}))
// Bun uses package default exports; this source checkout has no generated SDK build/types.
// Reuse the real pure predicates rather than fabricating connection behavior.
mock.module("@mentra/bluetooth-sdk/types",()=>bluetoothTypes)
mock.module("@mentra/bluetooth-sdk/internal",()=>({default:{setSelectedBluetoothAudio(){}}}))
mock.module(`${import.meta.dir}/meta-native.ts`,()=>({requireMetaNative:()=>({capture:nativeCapture,cancel:async()=>{},warmup:async()=>{}})}))
mock.module(`${import.meta.dir}/media-native.ts`,()=>({mediaStore:store,mediaId:()=>(++serial).toString(16).padStart(32,"0"),readMediaChunk:async()=>{}}))
const {PhonePhotoCoordinator}=await import("../../modules/engine/src/services/PhonePhotoCoordinatorCore")
const services=await import("./meta-services")
const {RoutedPhotoCoordinator}=await import("./routed-photo-coordinator")
const coordinator=new RoutedPhotoCoordinator({} as never,()=>({} as never),{} as never)
beforeEach(()=>{values.set("route","meta");values.set("meta-device","RB-1");services.setMetaPermissionSource(async()=>true);nativeCapture.mockClear()})
function actualHostSourcePorts(){
 const code=readFileSync(new URL("./perception/host.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("host.ts",code,ts.ScriptTarget.Latest,true)
 let object:ts.ObjectLiteralExpression|undefined
 const walk=(node:ts.Node)=>{if(ts.isNewExpression(node)&&node.expression.getText(ast)==="GlassFrameSource")object=node.arguments![0] as ts.ObjectLiteralExpression;ts.forEachChild(node,walk)};walk(ast)
 const props=object!.properties.filter(p=>["takePhoto","readBase64","discard","frameDiff"].includes(p.name?.getText(ast)??""))
 const js=ts.transpileModule(`const ports = {${props.map(p=>p.getText(ast)).join(",")}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
 const bindings={PERCEPTION_CAMERA_OWNER:owner,phonePhotoCoordinator:coordinator,fs:filesystem,withMetaPerceptionFile:services.withMetaPerceptionFile,isMetaTransientFrameId:(id:string)=>/^perception-frame-[0-9a-f]{32}$/.test(id),discardMetaPerceptionFrame:services.discardMetaPerceptionFrame,failure:(code:string)=>Error(code),mediaStore:store,BluetoothSdk:{measureRuntimeFrame:async(uri:string)=>{expect(files.has(uri)).toBe(true);return .1}}}
 return new Function(...Object.keys(bindings),js+"return ports;")(...Object.values(bindings)) as Pick<ConstructorParameters<typeof GlassFrameSource>[0],"takePhoto"|"readBase64"|"discard"|"frameDiff">
}
test("actual Host callbacks, coordinator and services deliver image through Bus without ledger writes",async()=>{
 await store.list(owner);const before=saves,callbacks=actualHostSourcePorts()
 const source=new GlassFrameSource({...callbacks,now:()=>performance.now(),owner,isMeta:()=>true,capabilities:async()=>({connected:true,camera:true,simultaneousAudioVideo:true,deviceId:"RB-1"}),conflict:()=>null,warmup:async()=>{},release:o=>services.cancelMetaPhoto(o),resetFrameDiff:()=>{},id:()=>"request",error:()=>{}})
 const bus=new PerceptionBus({now:()=>performance.now(),capture:()=>source.capture(),microphone:()=>{},videoWanted:(v,c)=>source.setWanted(v,c),error:()=>{}})
 bus.subscribe({id:"look",video:{rule:{interval_ms:2000},frame:()=>true}})
 const frame=await bus.requestFrame();expect(frame.data).toBe(TINY_JPEG_BASE64);expect(frame.deviceId).toBe("RB-1");expect(nativeCapture.mock.calls[0][1]).toMatch(/^perception-frame-[0-9a-f]{32}$/);expect(nativeCapture.mock.calls[0][2]).toBe("snapshot")
 expect(saves).toBe(before);await source.close();expect(await store.list(owner)).toEqual([]);expect([...files.keys()].filter(p=>p.includes("perception-frame-"))).toEqual([])
})
test("ordinary and HD photos still create owned durable rows",async()=>{
 for(const size of ["medium","max"] as const){const before=saves,p=await coordinator.takePhoto("saved-photo",{clientRequestId:"ordinary-"+size,size});expect(p.requestId).not.toStartWith("perception-frame-");expect(saves).toBeGreaterThan(before);expect(nativeCapture.mock.calls.at(-1)?.[2]).toBe(size==="max"?"photo":"snapshot");expect((await store.list("saved-photo")).some(a=>a.id===p.requestId)).toBe(true);await store.remove(p.requestId,"saved-photo")}
})
test("device changed during actual Native capture rejects and removes temporary file",async()=>{
 const original=nativeCapture.getMockImplementation()!;nativeCapture.mockImplementationOnce(async(...args)=>{const p=await original(...args);values.set("meta-device","RB-2");return p});await expect(coordinator.takePerceptionFrame(owner,"change")).rejects.toThrow("GLASSES_IDENTITY_CHANGED");expect([...files.keys()].filter(p=>p.includes("perception-frame-"))).toEqual([])
})
test("Mentra route uses original superclass path",async()=>{
 values.set("route","mentra");const prior=PhonePhotoCoordinator.prototype.takePhoto
 PhonePhotoCoordinator.prototype.takePhoto=async(_o,opts)=>({photoUrl:"mentra-photo",mimeType:"image/jpeg",size:1,requestId:opts.clientRequestId!})
 try{expect(await coordinator.takePerceptionFrame(owner,"mentra")).toMatchObject({photoUrl:"mentra-photo",requestId:"mentra"});expect(nativeCapture).not.toHaveBeenCalled()}finally{PhonePhotoCoordinator.prototype.takePhoto=prior}
})

test("X3 temporary frame uses the actual Host read/diff/discard ports without creating media rows",async()=>{
 values.set("route","x3")
 const token={},uri="file:///cache/aios-x3-look/test.jpg"
 const before=saves
 await coordinator.setX3PhotoProvider({identity:()=>token,capture:async()=>{throw Error("UNEXPECTED_SAVE")},look:async(o,r)=>{
  files.set(uri,123)
  return {owner:o,request:r,uri,bytes:123,width:10,height:10,source:"native_photo",device_id:"x3-native",sdk_version:"bridge-v1",elapsed_ms:1,frame_age_ms:1,captureLowerBoundMs:performance.now(),capturedElapsedNs:"123",release:async()=>{files.delete(uri)}}
 }})
 try{
  const ports=actualHostSourcePorts(),photo=await ports.takePhoto(owner,"x3-frame",new AbortController().signal)
  expect(await ports.readBase64(photo.photoUrl)).toBe(TINY_JPEG_BASE64)
  expect(await ports.frameDiff!(photo.photoUrl)).toBe(.1)
  await ports.discard(photo.requestId,owner)
  expect(files.has(uri)).toBe(false);expect(saves).toBe(before);expect(nativeCapture).not.toHaveBeenCalled()
  await expect(ports.readBase64(uri)).rejects.toThrow("INVALID_CAPTURE")
 }finally{await coordinator.setX3PhotoProvider()}
})
