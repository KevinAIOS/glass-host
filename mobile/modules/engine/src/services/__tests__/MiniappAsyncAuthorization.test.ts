import {describe, test, expect} from "bun:test"
import {MiniappAsyncAuthorization, type AuthorizationContext, type AsyncAuthorization} from "../MiniappAsyncAuthorization"
const request: AuthorizationContext = {phase: "request", operation: "photo", useId: "1"}
const deferred = <T>() => {let resolve!: (v:T) => void; const promise = new Promise<T>(yes => {resolve = yes}); return {promise, resolve}}
const flush = async () => {for (let i=0;i<20;i++) await Promise.resolve()}
function setup(authorize: AsyncAuthorization) {
  let scope = {}, stopped = 0
  const timers = new Map<object, () => void>()
  const gate = new MiniappAsyncAuthorization({authorize, current: (_, s) => s === scope,
    revoke: async () => {stopped++}, timers: {setTimeout: fn => {const id={};timers.set(id, fn);return id}, clearTimeout: id => {timers.delete(id as object)}}})
  return {gate, get scope(){return scope}, replace:()=>{gate.invalidate(scope);scope={}}, stopped:()=>stopped,
    tick:()=>{const tasks=[...timers.values()];timers.clear();tasks.forEach(fn=>fn())}}
}
describe("async sensor delivery boundary", () => {
  test("ordinary App remains synchronous and never acquires a resource monitor", () => {
    const h=setup(()=>undefined);let n=0
    h.gate.check("app",h.scope,["CAMERA"],request,()=>n++,()=>{throw Error("denied")})
    expect(n).toBe(1);h.tick();expect(h.stopped()).toBe(0)
  })
  test("request waits for backend, and delayed result rechecks after revoke", async () => {
    let allowed=true; const h=setup(async()=>allowed), received:string[]=[]
    h.gate.check("exp",h.scope,["CAMERA"],request,()=>received.push("capture"),()=>received.push("denied"))
    expect(received).toEqual([]);await flush();expect(received).toEqual(["capture"])
    allowed=false
    h.gate.check("exp",h.scope,["CAMERA"],{...request,phase:"result"},()=>received.push("secret"),()=>received.push("denied"))
    await flush();expect(received).toEqual(["capture","denied"]);expect(h.stopped()).toBe(1)
  })
  test("account/run replacement suppresses pending requests and data even when backend returns true", async () => {
    for (const phase of ["request","result","stream"] as const) {
      const d=deferred<boolean>(), h=setup(()=>d.promise);let delivered=0
      h.gate.check("exp",h.scope,["MICROPHONE"],{...request,phase},()=>delivered++,()=>{})
      h.replace();d.resolve(true);await flush()
      expect(delivered).toBe(0);expect(h.stopped()).toBe(0)
    }
  })
  test("a revocation generation blocks another already-authorized in-flight result", async () => {
    const d=deferred<boolean>();let calls=0, received=0
    const h=setup(()=> ++calls===1 ? d.promise : Promise.resolve(false))
    h.gate.check("exp",h.scope,["CAMERA"],{...request,phase:"result"},()=>received++,()=>{})
    h.gate.check("exp",h.scope,["CAMERA"],{...request,phase:"stream"},()=>received++,()=>{})
    await flush();d.resolve(true);await flush();expect(received).toBe(0);expect(h.stopped()).toBe(1)
  })
  test("streams hold only one newest queued sample and authorize every delivered sample", async () => {
    const pending:ReturnType<typeof deferred<boolean>>[]=[], delivered:number[]=[]
    const h=setup(()=>{const d=deferred<boolean>();pending.push(d);return d.promise})
    for(let i=0;i<100;i++) h.gate.check("exp",h.scope,["MICROPHONE"],{...request,phase:"stream"},()=>delivered.push(i),()=>{},"audio")
    expect(pending.length).toBe(1);pending[0].resolve(true);await flush()
    expect(delivered).toEqual([0]);expect(pending.length).toBe(2)
    pending[1].resolve(false);await flush();expect(delivered).toEqual([0]);expect(h.stopped()).toBe(1)
  })
  test("background resource monitor closes capture without waiting for another sample", async () => {
    let allowed=true;const h=setup(async()=>allowed)
    h.gate.check("exp",h.scope,["CAMERA"],request,()=>{},()=>{})
    await flush();allowed=false;h.tick();await flush();expect(h.stopped()).toBe(1)
    h.tick();await flush();expect(h.stopped()).toBe(1)
  })
  test("a previously managed instance cannot fall back after its mapping disappears", async () => {
    let mapped=true;const h=setup(()=>mapped ? Promise.resolve(true) : undefined);let samples=0
    h.gate.check("exp",h.scope,["CAMERA"],request,()=>{},()=>{})
    await flush();mapped=false
    h.gate.check("exp",h.scope,["CAMERA"],{...request,phase:"stream"},()=>samples++,()=>{})
    await flush();expect(samples).toBe(0);expect(h.stopped()).toBe(1)
  })
  test("backend errors are denial, with no sample or ordinary-App fallback", async () => {
    const h=setup(async()=>{throw Error("no current run")});let delivered=0, message=""
    h.gate.check("exp",h.scope,["LOCATION"],request,()=>delivered++,s=>{message=s})
    await flush();expect(delivered).toBe(0);expect(message).toBe("no current run");expect(h.stopped()).toBe(1)
  })
})
