/** Metadata only; this retention bound does not extend permission or prevent
 * earlier capacity eviction. v0 is bounded by the production material window. */
export const MAX_PROGRAM_RETENTION_MS = 30000
export const LEGACY_PROGRAM_RETENTION_MS = 10000
export const validProgramRetention = (value: unknown) => value === undefined ||
 (Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_PROGRAM_RETENTION_MS)
export function programRetentionMs(program: {retention_ms?: number}) {
 if (!validProgramRetention(program.retention_ms)) throw Error('REALITY_PROGRAM_CONFIG_INVALID')
 return program.retention_ms ?? LEGACY_PROGRAM_RETENTION_MS
}
export type ProgramBinding = {program_id: string; binding_id: string; generation: number; subscription: {id: string; version: number}; experience_slug: string; package_name: string; mount_id: string; retention_ms?: number}
/** expires_at_ms is internal monotonic time; the adapter maps it to the chunk clock. */
export type ProgramReference = {ref: string; program_id: string; retention_ms: number; expires_at_ms: number}
type Sample = {id: string; uploaded: Promise<boolean>; at: number; expiresAt: number; valid: boolean; cancel(): void}
type Grant = {sample: Sample; program: ProgramBinding; owner: string; stream: string; expiresAt: number}
export class ProgramFrames {
 private samples = new WeakMap<object, Sample>()
 private refs = new Map<string, Grant>()
 private pending = new Set<Sample>()
 private serial = 0
 constructor(private now: () => number) {}
 clear() {for(const s of this.pending)s.cancel();this.pending.clear();this.samples = new WeakMap(); this.refs.clear()}
 revoke(stream: string) {for (const [id,g] of this.refs) if(g.stream===stream)this.refs.delete(id)}
 stage(frame: object, id: string, uploaded: Promise<boolean>, retentionMs = LEGACY_PROGRAM_RETENTION_MS) {
  if (!validProgramRetention(retentionMs)) throw Error('REALITY_PROGRAM_CONFIG_INVALID')
  let cancel!:()=>void
  const cancelled=new Promise<boolean>(resolve=>{cancel=()=>resolve(false)})
  const at=this.now()
  const sample:Sample={id,uploaded:Promise.race([uploaded,cancelled]),at,expiresAt:at+retentionMs,valid:true,cancel:()=>{sample.valid=false;cancel()}}
  this.samples.set(frame,sample);this.pending.add(sample)
  while(this.pending.size>128){const oldest=this.pending.values().next().value!;oldest.cancel();this.pending.delete(oldest)}
 }
 expose(frame: object,owner: string,stream: string,programs: ProgramBinding[]): ProgramReference[] {
  this.prune()
  const sample=this.samples.get(frame);if(!sample||!sample.valid||this.now()>sample.expiresAt)return []
  return programs.filter(p=>p.package_name===owner).flatMap(program=>{
   const retention_ms=Math.min(programRetentionMs(program),sample.expiresAt-sample.at)
   const expiresAt=sample.at+retention_ms
   if(this.now()>expiresAt)return []
   const ref=`pr-${++this.serial}`;this.refs.set(ref,{sample,program,owner,stream,expiresAt})
   while(this.refs.size>128)this.refs.delete(this.refs.keys().next().value!)
   return [{ref,program_id:program.program_id,retention_ms,expires_at_ms:expiresAt}]
  })
 }
 private prune(){const now=this.now();for(const s of this.pending)if(now>s.expiresAt){s.cancel();this.pending.delete(s)};for(const [id,g] of this.refs)if(now>g.expiresAt)this.refs.delete(id)}
 get(ref: unknown,owner: string,stream: string){return this.getMany([ref],owner,stream)[0]}
 getMany(refs: unknown[],owner: string,stream: string){
  const grants=refs.map(ref=>typeof ref==='string'?this.refs.get(ref):undefined)
  // Inspect the whole evidence set before pruning so checking a newer frame
  // does not erase the older frame's expiration reason. No tombstones needed.
  const own=grants.every((g):g is Grant=>!!g&&g.owner===owner&&g.stream===stream)
  const expired=own&&grants.some(g=>this.now()>g!.expiresAt)
  this.prune()
  if(expired)throw Error('REALITY_PROGRAM_FRAME_EXPIRED')
  if(!own||grants.some(g=>!g!.sample.valid))throw Error('REALITY_PROGRAM_FRAME_UNKNOWN')
  return grants as Grant[]
 }
}
