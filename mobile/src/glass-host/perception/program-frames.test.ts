import {test,expect} from 'bun:test'
import {ProgramFrames} from './program-frames'
const binding={program_id:'p',binding_id:'b',generation:1,subscription:{id:'s',version:1},experience_slug:'e',package_name:'app',mount_id:'mount'}
test('same object only, bounded references, TTL, stream revoke and clear',()=>{
 let now=1;const r=new ProgramFrames(()=>now),frame={};r.stage(frame,'phone-1',Promise.resolve(true));expect(r.expose({},'app','s',[binding])).toEqual([]);const first=r.expose(frame,'app','s',[binding])[0]
 for(let i=0;i<128;i++)r.expose(frame,'app','s',[binding]);expect(()=>r.get(first.ref,'app','s')).toThrow()
 const recent=r.expose(frame,'app','s',[binding])[0];expect(()=>r.get(recent.ref,'other','s')).toThrow();expect(()=>r.get(recent.ref,'app','other')).toThrow();now=10002;expect(()=>r.get(recent.ref,'app','s')).toThrow()
 r.stage(frame,'phone-2',Promise.resolve(true));const next=r.expose(frame,'app','s',[binding])[0];r.revoke('s');expect(()=>r.get(next.ref,'app','s')).toThrow();r.clear();expect(r.expose(frame,'app','s',[binding])).toEqual([])
})

test('negotiated retention covers five samples and authorization wait, expires without extending permission',()=>{
 let now=0;const r=new ProgramFrames(()=>now), refs:string[]=[];const negotiated={...binding,retention_ms:30000}
 for(let i=0;i<5;i++){now=i*3000;const frame={};r.stage(frame,`f${i}`,Promise.resolve(true),30000);const ref=r.expose(frame,'app','s',[negotiated])[0];expect(ref.retention_ms).toBe(30000);expect(ref.expires_at_ms).toBe(now+30000);refs.push(ref.ref)}
 for(const ref of refs)expect(()=>r.get(ref,'app','s')).not.toThrow()
 now+=500;for(const ref of refs)expect(()=>r.get(ref,'app','s')).not.toThrow()
 now=30001;expect(()=>r.get(refs[0],'app','s')).toThrow('FRAME_EXPIRED');expect(()=>r.get(refs[0],'app','s')).toThrow('FRAME_UNKNOWN')
 expect(()=>r.get(refs[4],'other','s')).toThrow('FRAME_UNKNOWN');r.revoke('s');expect(()=>r.get(refs[4],'app','s')).toThrow('FRAME_UNKNOWN')
})
test('old bindings retain 10s and one sample can have separately bounded grants',()=>{
 let now=0;const r=new ProgramFrames(()=>now),frame={};r.stage(frame,'f',Promise.resolve(true),30000)
 const refs=r.expose(frame,'app','s',[binding,{...binding,binding_id:'long',retention_ms:30000}]);expect(refs.map(x=>x.retention_ms)).toEqual([10000,30000])
 now=10500;expect(()=>r.get(refs[0].ref,'app','s')).toThrow('FRAME_EXPIRED');expect(()=>r.get(refs[1].ref,'app','s')).not.toThrow();r.clear();expect(()=>r.get(refs[1].ref,'app','s')).toThrow('FRAME_UNKNOWN')
})
test('retention cannot exceed protocol bound or accept invalid numeric values',()=>{
 const r=new ProgramFrames(()=>0),frame={};for(const value of [0,-1,30001,Infinity,NaN,1.5])expect(()=>r.stage(frame,'f',Promise.resolve(true),value)).toThrow('CONFIG_INVALID')
 r.stage(frame,'f',Promise.resolve(true),30000);for(const value of [0,30001,Infinity])expect(()=>r.expose(frame,'app','s',[{...binding,retention_ms:value}])).toThrow('CONFIG_INVALID')
})
