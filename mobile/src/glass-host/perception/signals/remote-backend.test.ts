import {describe, expect, it} from "bun:test"
import type {Subscription, SubscriptionEvent, SubscriptionStatus} from "../contracts"
import {RemoteSubscriptionBackend, type InstalledCodeExperience, type RemoteSubscriptionDeps} from "./remote-backend"

const OWNER = "local.experience.shop"
const binding: InstalledCodeExperience = {slug: "shop", digest: "approved-release", packageName: OWNER, packageDigest: "verified-zip"}
const sub = (id = "runtime-watch"): Subscription => ({schema_version: "v1alpha", id, when: {kind: "signal", expr: {signal: "time.local", op: "eq", value: "08:00"}}})
const status = (id: string, origin: "manifest" | "runtime" = "runtime"): SubscriptionStatus => ({subscription_id: id, origin, written_by: "developer", kind: "signal", state: "active", created_at: 1})
const event = (id: string): SubscriptionEvent => ({schema_version: "v1alpha", event_id: id, subscription_id: "manifest-watch", kind: "signal", occurred_at: 1, delivered_at: 2})
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function harness(onWake?: RemoteSubscriptionDeps["onWake"]) {
  let now = 1000, nextRun = 0
  const data = {lease: "lease-one", binding: {...binding} as InstalledCodeExperience | null,
    subscriptions: [status("manifest-watch", "manifest")], events: [] as {sequence: number; experience: string; type: "wake" | "event"; event: SubscriptionEvent}[]}
  const calls: {path: string; method: string; body?: unknown}[] = []
  const wakes: unknown[] = [], invalidated: string[][] = [], errors: unknown[] = []
  let override: ((path: string, method: string, body?: unknown) => Promise<unknown> | undefined) | undefined
  const timers: {fn: () => void; cancelled: boolean}[] = []
  const backend = new RemoteSubscriptionBackend({
    now: () => now, resolve: async owner => owner === OWNER ? data.binding : null,
    onWake: onWake ?? ((owner, context) => {wakes.push({owner, context})}),
    onInvalidated: owners => invalidated.push(owners), onError: error => errors.push(error),
    timers: {setTimeout: fn => {const timer = {fn, cancelled: false}; timers.push(timer); return timer}, clearTimeout: id => {(id as typeof timers[number]).cancelled = true}},
    request: async (path, method, raw) => {
      calls.push({path, method, ...(raw === undefined ? {} : {body: raw})})
      const replaced = override?.(path, method, raw)
      if (replaced) return replaced
      const body = raw as {subscription?: Subscription; request_id?: string} | undefined
      if (path.endsWith("/source")) return {source: {lease_id: data.lease, expires_in_ms: 60000}}
      if (path.includes("/events?")) return {events: data.events, cursor: data.events.at(-1)?.sequence ?? 0}
      if (path.endsWith("/mount") && method === "PUT") return {ok: true, subscriptions: data.subscriptions}
      if (path.includes("/mount?") && method === "DELETE") return {ok: true}
      if (path.endsWith("/runs") && method === "POST") return {ok: true, run_id: `run-${++nextRun}`}
      if (path.includes("/runs/") && method === "DELETE") {data.subscriptions = data.subscriptions.filter(s => s.origin === "manifest"); return {ok: true}}
      if (path.endsWith("/subscriptions") && method === "POST") {const s = status(body!.subscription!.id); data.subscriptions.push(s); return {ok: true, subscription: s}}
      if (path.includes("/subscriptions?") && method === "GET") return {subscriptions: data.subscriptions}
      const id = decodeURIComponent(path.split("/subscriptions/")[1]?.split(/[/?]/)[0] ?? "")
      const found = data.subscriptions.find(s => s.subscription_id === id)
      if (!found) return {ok: false, error: {code: "aios.error.not_found", message: "missing subscription", retryable: false}}
      if (method === "DELETE") {data.subscriptions = data.subscriptions.filter(s => s !== found); return {ok: true}}
      found.state = path.endsWith("/pause") ? "paused" : "active"
      return {ok: true, subscription: found}
    },
  })
  return {backend, calls, wakes, invalidated, errors, data, timers, time: (value: number) => {now = value},
    override: (fn: typeof override) => {override = fn}}
}

describe("remote Experience subscription backend", () => {
  it("only mounts a verified installed code package, including both immutable digests", async () => {
    const h = harness()
    expect(await h.backend.mount("ordinary.app")).toMatchObject({ok: false, error: {code: "aios.error.permission_denied"}})
    expect(h.calls).toEqual([])
    expect(await h.backend.mount(OWNER)).toMatchObject({ok: true, value: [{origin: "manifest"}]})
    expect(h.calls[1]).toEqual({path: "/api/v1/phone/perception/experiences/shop/mount", method: "PUT",
      body: {lease_id: "lease-one", digest: binding.digest, package_name: OWNER, package_digest: binding.packageDigest}})
    h.data.binding = {...binding, packageName: "another.app"}
    expect(await h.backend.mount(OWNER)).toMatchObject({ok: false})
  })

  it("uses the real subscribe/list/pause/resume/delete routes and reports state changes", async () => {
    const h = harness(), changes: unknown[] = []
    h.backend.onStateChanged((owner, change) => changes.push({owner, change}))
    expect(await h.backend.subscribe(OWNER, sub(), {grantedManifestPermissions: []})).toMatchObject({ok: true, value: {subscription_id: "runtime-watch"}})
    expect(await h.backend.pause(OWNER, "runtime-watch", 5000)).toMatchObject({ok: true, value: {state: "paused"}})
    expect(h.calls.find(c => c.path.endsWith("/pause"))?.body).toEqual({lease_id: "lease-one", for_ms: 5000})
    expect(await h.backend.resume(OWNER, "runtime-watch")).toMatchObject({ok: true, value: {state: "active"}})
    expect((await h.backend.list(OWNER)).map(s => s.subscription_id)).toEqual(["manifest-watch", "runtime-watch"])
    expect(await h.backend.unsubscribe(OWNER, "runtime-watch")).toEqual({ok: true, value: undefined})
    expect(changes).toEqual([
      {owner: OWNER, change: expect.objectContaining({from: "active", to: "paused", reason: "developer"})},
      {owner: OWNER, change: expect.objectContaining({from: "paused", to: "active", reason: "developer"})},
      {owner: OWNER, change: expect.objectContaining({from: "active", to: "removed", reason: "developer"})},
    ])
  })

  it("delivers only this mounted owner's events once per sequence and wraps manifest wakes", async () => {
    const h = harness(), delivered: unknown[] = []
    h.backend.onEvent((owner, e) => delivered.push({owner, e}))
    await h.backend.mount(OWNER)
    h.data.events = [
      {sequence: 1, experience: "other-account", type: "wake", event: event("foreign")},
      {sequence: 2, experience: "shop", type: "wake", event: event("wake")},
      {sequence: 3, experience: "shop", type: "event", event: event("runtime")},
    ]
    await h.backend.poll(); await h.backend.poll()
    expect(h.wakes).toEqual([{owner: OWNER, context: {schema_version: "v1alpha", start_reason: "subscription", event: event("wake")}}])
    expect(delivered).toEqual([{owner: OWNER, e: event("runtime")}])
    expect(h.calls.at(-1)?.path).toEndWith("lease_id=lease-one&after=3")
  })

  it("waits for each wake's actual startup/delivery before handling the next", async () => {
    const seen: string[] = []
    let release!: () => void
    const h = harness(async (_owner, context) => {seen.push(context.event!.event_id); if (seen.length === 1) await new Promise<void>(resolve => {release = resolve})})
    await h.backend.mount(OWNER)
    h.data.events = [1, 2].map(sequence => ({sequence, experience: "shop", type: "wake", event: event(`wake-${sequence}`)}))
    const polling = h.backend.poll()
    await flush()
    expect(seen).toEqual(["wake-1"])
    release(); await polling
    expect(seen).toEqual(["wake-1", "wake-2"])
  })

  it("reset discards a late event response and does not remount/replay the old subscriptions", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    let reply!: (value: unknown) => void
    h.override(path => path.includes("/events?") ? new Promise(resolve => {reply = resolve}) : undefined)
    const polling = h.backend.poll(); await flush()
    h.backend.reset()
    reply({events: [{sequence: 1, experience: "shop", type: "wake", event: event("late")}], cursor: 1})
    await polling
    expect(h.wakes).toEqual([])
    expect(h.invalidated).toContainEqual([OWNER])
    h.override(undefined); h.data.lease = "lease-two"
    await h.backend.poll()
    expect(h.calls.filter(c => c.method === "PUT")).toHaveLength(1)
    expect(h.backend.currentSource()?.lease_id).toBe("lease-two")
  })

  it("ends runtime authority and subscriptions on stop but keeps the installed manifest wake mount", async () => {
    const h = harness()
    expect(await h.backend.beginRun(OWNER, "start-one")).toEqual({ok: true, value: {run_id: "run-1"}})
    expect(h.backend.runId(OWNER)).toBe("run-1")
    await h.backend.subscribe(OWNER, sub(), {grantedManifestPermissions: []})
    await h.backend.endRun(OWNER)
    expect(h.backend.runId(OWNER)).toBeNull()
    expect((await h.backend.list(OWNER)).map(s => s.origin)).toEqual(["manifest"])
    expect(h.calls.some(c => c.method === "DELETE" && c.path.includes("/mount?"))).toBe(false)
    h.data.events = [{sequence: 1, experience: "shop", type: "wake", event: event("next-run")}]
    await h.backend.poll()
    expect(h.wakes).toHaveLength(1)
  })

  it("does not publish a beginRun response after the code already stopped; retires its late run", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    let reply!: (value: unknown) => void
    h.override(path => path.endsWith("/runs") ? new Promise(resolve => {reply = resolve}) : undefined)
    const start = h.backend.beginRun(OWNER, "late-start"); await flush()
    await h.backend.endRun(OWNER)
    reply({ok: true, run_id: "late-run"})
    expect(await start).toMatchObject({ok: false})
    expect(h.backend.runId(OWNER)).toBeNull()
    expect(h.calls.some(c => c.method === "DELETE" && c.path.includes("/runs/late-run?"))).toBe(true)
  })

  it("rejects stale account/source errors, dropping the cached run and polling authority", async () => {
    const h = harness()
    await h.backend.beginRun(OWNER, "start-one")
    h.override(path => path.includes("/events?") ? Promise.reject(Object.assign(new Error("REALITY_SOURCE_EXPIRED"), {status: 409})) : undefined)
    await expect(h.backend.poll()).rejects.toThrow("REALITY_SOURCE_EXPIRED")
    expect(h.backend.currentSource()).toBeNull()
    expect(h.backend.runId(OWNER)).toBeNull()
    expect(h.invalidated).toContainEqual([OWNER])
  })

  it("does not deliver a wake after the approved package identity changes", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.data.binding = {...binding, packageDigest: "different-package"}
    h.data.events = [{sequence: 1, experience: "shop", type: "wake", event: event("wrong-package")}]
    await h.backend.poll()
    expect(h.wakes).toEqual([])
  })

  it("refreshes the same live source lease without losing the installed wake mount", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.time(62000)
    h.data.events = [{sequence: 1, experience: "shop", type: "wake", event: event("still-connected")}]
    await h.backend.poll()
    expect(h.wakes).toHaveLength(1)
    expect(h.invalidated).toEqual([])
    expect(h.calls.filter(c => c.method === "PUT")).toHaveLength(1)
  })

  it("a different source lease drops old wake mounts without replaying them", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.time(62000); h.data.lease = "replacement-connection"
    h.data.events = [{sequence: 1, experience: "shop", type: "wake", event: event("stale")}]
    await h.backend.poll()
    expect(h.wakes).toEqual([])
    expect(h.invalidated).toContainEqual([OWNER])
    expect(h.calls.filter(c => c.method === "PUT")).toHaveLength(1)
  })

  it("close clears authority and cancels the scheduled poll", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.backend.start(); h.backend.start()
    expect(h.timers).toHaveLength(1)
    h.backend.close()
    expect(h.timers[0].cancelled).toBe(true)
    expect(h.backend.currentSource()).toBeNull()
  })
  it("polls with nothing mounted, so a server-side code Experience can speak (output push needs no mount)", async () => {
    const calls: string[] = [], codes: unknown[] = []
    const backend = new RemoteSubscriptionBackend({
      now: () => 1000, resolve: async () => null, onWake: () => {}, onCode: (slug, ev) => codes.push({slug, ev}),
      timers: {setTimeout: () => 0, clearTimeout: () => {}},
      request: async path => {
        calls.push(path)
        if (path.endsWith("/source")) return {source: {lease_id: "lease-one", expires_in_ms: 60000}}
        if (path.includes("/events?")) return {cursor: 1, events: [{sequence: 1, type: "code", experience: "bg-pill",
          code_event: {event_id: "cev_1", type: "output", data: {output_ref: "utt_1", kind: "speak", text: "记得吃药"}}}]}
        return {}
      },
    })
    await backend.poll()
    expect(calls.some(path => path.includes("/events?lease_id=lease-one"))).toBe(true)
    expect(codes).toEqual([{slug: "bg-pill", ev: {event_id: "cev_1", type: "output", data: {output_ref: "utt_1", kind: "speak", text: "记得吃药"}}}])
  })
})

it("retires a created run when only cached lease expires during beginRun", async () => {
 const h=harness();await h.backend.mount(OWNER)
 let reply!:(v:unknown)=>void
 h.override((path,method)=>path.endsWith("/runs")&&method==="POST"?new Promise(resolve=>{reply=resolve}):undefined)
 const start=h.backend.beginRun(OWNER,"lease-bound-start");await flush()
 h.time(62000);reply({ok:true,run_id:"late-lease-run"})
 expect(await start).toMatchObject({ok:false,error:{message:"Phone source or Experience binding changed"}})
 await flush()
 expect(h.backend.runId(OWNER)).toBeNull()
 expect(h.calls.filter(c=>c.method==="DELETE")).toEqual([{path:"/api/v1/phone/perception/experiences/shop/runs/late-lease-run?lease_id=lease-one",method:"DELETE"}])
 expect(h.calls.filter(c=>c.path.endsWith("/runs")&&c.method==="POST")).toHaveLength(1)
})

it("reports failed stale-run cleanup without reacquiring authority or retrying creation", async () => {
 const h=harness();await h.backend.mount(OWNER)
 let reply!:(v:unknown)=>void
 const failure=new Error("cleanup transport failed")
 h.override((path,method)=>path.endsWith("/runs")&&method==="POST"?new Promise(resolve=>{reply=resolve}):method==="DELETE"?Promise.reject(failure):undefined)
 const start=h.backend.beginRun(OWNER,"stale-start");await flush()
 h.time(62000);reply({ok:true,run_id:"unretired-run"})
 expect(await start).toMatchObject({ok:false});await flush()
 expect(h.errors).toContain(failure)
 expect(h.calls.filter(c=>c.path.endsWith("/source"))).toHaveLength(1)
 expect(h.calls.filter(c=>c.path.endsWith("/runs")&&c.method==="POST")).toHaveLength(1)
})
