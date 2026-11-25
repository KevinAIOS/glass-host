import {describe, expect, it} from "bun:test"
import {RemoteSubscriptionBackend, type InstalledCodeExperience} from "./remote-backend"
import {harness as codeHarness} from "../../code/__tests__/harness"
import {OWNER as CODE_OWNER} from "../../code/__tests__/fake-hub"

const OWNER = "dev.aios.multitimer"
const binding: InstalledCodeExperience = {slug: "multi-pot-timers", digest: "release", packageName: OWNER, packageDigest: "zip"}
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function harness(code = true, receive?: (event: Record<string, unknown>, epoch: string) => void, timing?: (delivery: unknown, lease: string, notificationOnly?: boolean) => void) {
  let lease = "lease"
  let events: Array<Record<string, unknown>> = [], epoch = "boot-1"
  const calls: Array<{path: string; method: string; body?: unknown}> = []
  const seen = {errors: [] as unknown[], mounted: [] as unknown[], reality: [] as unknown[], code: [] as unknown[], epochs: [] as string[], wakes: [] as unknown[]}
  const backend = new RemoteSubscriptionBackend({
    hostSdk: "0.5.0",
    onRealityReceipt: timing,
    resolve: async owner => owner === OWNER ? binding : null,
    onWake: (owner, context) => {seen.wakes.push({owner, context})},
    isCode: () => code,
    onMounted: (owner, result) => seen.mounted.push({owner, ...result}),
    onReality: (owner, event, e) => {seen.reality.push({owner, sequence: event.sequence, type: event.type, epoch: e}); receive?.(event, e); return {accepted: true}},
    onError: error => {seen.errors.push(error)},
    onCode: (slug, event) => seen.code.push({slug, event}),
    onEpoch: e => seen.epochs.push(e),
    timers: {setTimeout: () => 0, clearTimeout: () => {}},
    request: async (path, method, body) => {
      calls.push({path, method, ...(body === undefined ? {} : {body})})
      if (path.endsWith("/source")) return {source: {lease_id: lease, expires_in_ms: 60000}}
      if (path.endsWith("/mount") && method === "PUT") return {ok: true, subscriptions: [], mount_id: "mount_7", code: {mount_id: "mount_7", installation: "0.6.0", timers: [], pending_lifecycle: ["install"]}}
      if (path.includes("/events?")) {
        const after = Number(new URL(path, "http://h").searchParams.get("after"))
        const items = events.filter(e => Number(e.sequence) > after)
        return {events: items, cursor: Math.max(0, ...events.map(e => Number(e.sequence))), wait_supported: true, wait_max_ms: 8000, epoch}
      }
      return {ok: true}
    },
  })
  return {backend, calls, seen, setLease: (value: string) => {lease = value}, setEvents: (next: typeof events) => {events = next}, setEpoch: (e: string) => {epoch = e}}
}
const signal = (sequence: number) => ({sequence, experience: "multi-pot-timers", type: "wake", run_id: null,
  event: {schema_version: "v1alpha", event_id: `e${sequence}`, subscription_id: "pot-boiling", kind: "signal", occurred_at: 1, delivered_at: 2}})

describe("RemoteSubscriptionBackend for code Experiences", () => {
  it("sends host_sdk with the mount and hands mount_id and code back", async () => {
    const h = harness()
    expect((await h.backend.mount(OWNER)).ok).toBe(true)
    expect(h.calls.find(c => c.method === "PUT")!.body).toMatchObject({host_sdk: "0.5.0", package_name: OWNER})
    expect(h.seen.mounted).toEqual([{owner: OWNER, mount_id: "mount_7", code: {mount_id: "mount_7", installation: "0.6.0", timers: [], pending_lifecycle: ["install"]}}])
    expect(h.backend.mountId(OWNER)).toBe("mount_7")
  })
  it("routes Reality events to code handlers (not wake) and code events by slug", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.setEvents([signal(1), {sequence: 2, experience: "multi-pot-timers", type: "utterance", utterance: {text: "开始一号锅"}},
      {sequence: 3, experience: "promise-reminders", type: "code", code_event: {event_id: "cev_out", type: "output"}}])
    await h.backend.poll()
    expect(h.seen.wakes).toEqual([])
    expect(h.seen.reality).toEqual([{owner: OWNER, sequence: 1, type: "wake", epoch: JSON.stringify(["boot-1", "lease"])}, {owner: OWNER, sequence: 2, type: "utterance", epoch: JSON.stringify(["boot-1", "lease"])}])
    expect(h.seen.code).toEqual([{slug: "promise-reminders", event: {event_id: "cev_out", type: "output"}}])
  })
  it("a new Hub epoch resets the cursor so events numbered from 1 again are not skipped", async () => {
    const h = harness()
    await h.backend.mount(OWNER)
    h.setEvents([signal(40)])
    await h.backend.poll()
    h.setEpoch("boot-2")
    h.setEvents([signal(1)])
    await h.backend.poll()
    expect(h.seen.epochs).toEqual(["boot-2"])
    expect(h.calls.filter(c => c.path.includes("/events?")).at(-1)!.path).toContain("after=40")
    await h.backend.poll()
    expect(h.calls.filter(c => c.path.includes("/events?")).at(-1)!.path).toContain("after=0")
    expect(h.seen.reality.map(r => (r as {sequence: number}).sequence)).toEqual([40, 1])
  })
  it("ordinary phone Apps keep the wake path", async () => {
    const h = harness(false)
    await h.backend.mount(OWNER)
    h.setEvents([signal(1)])
    await h.backend.poll()
    await flush()
    expect(h.seen.reality).toEqual([])
    expect(h.seen.wakes).toHaveLength(1)
  })
})


describe("material supplement route isolation", () => {
  const packet = () => ({...signal(1), event: {...signal(1).event, rr_delivery: {phase: "supplement", call_id: "original", material_revision: 1, context: {frames: []}}}})
  it("does not turn supplements into a wake for a non-code Experience", async () => {
    const h = harness(false);await h.backend.mount(OWNER);h.setEvents([packet()]);await h.backend.poll()
    expect(h.seen.wakes).toEqual([]);expect(h.seen.reality).toEqual([]);expect(h.seen.errors).toHaveLength(1)
  })
  it("rejects another run before code dispatch and admits current null run", async () => {
    const h = harness();await h.backend.mount(OWNER)
    h.setEvents([{...packet(), run_id: "old-run"}]);await h.backend.poll();expect(h.seen.reality).toEqual([]);expect(h.seen.errors).toHaveLength(1)
    h.setEvents([{...packet(), sequence: 2}]);await h.backend.poll();expect(h.seen.reality).toHaveLength(1)
    expect(h.calls.some(c => c.path.includes("/runs") && c.method === "POST")).toBe(false)
  })
})


it("a replaced source under the same Hub delivers sequence 1 despite a persisted sequence 43", async () => {
  const received: number[] = []
  const phone = codeHarness({onSignal: event => {received.push(event.seq)}, onMount() {}, onUnmount() {}, onTimer() {}, onButton() {}, tools: {start_pot_step: () => ({})}})
  phone.mount()
  const h = harness(true, (event, epoch) => {phone.host.realityEvent(CODE_OWNER, event, epoch)})
  await h.backend.mount(OWNER)
  h.setEvents([signal(43)])
  await h.backend.poll(); await phone.clock.advance(10)
  expect(received).toEqual([43])
  h.backend.reset(); h.setLease("replacement-lease"); h.setEvents([signal(1)])
  await h.backend.mount(OWNER)
  await h.backend.poll(); await phone.clock.advance(10)
  expect(received).toEqual([43, 1])
  // Recreating the transport for the same live source must still suppress replay.
  h.backend.reset(); await h.backend.mount(OWNER)
  await h.backend.poll(); await phone.clock.advance(10)
  expect(received).toEqual([43, 1])
})

it("timing notifications need no phone mount and never invoke Experience handlers", async()=>{
 const seen:unknown[]=[];const h=harness(true,undefined,(d,l,n)=>{seen.push([d,l,n])})
 const d={schema:"aios.reality-delivery/v0",event_id:"x",experience:"server-only"}
 h.setEvents([{sequence:1,experience:"server-only",type:"reality_timing",event:d}])
 await h.backend.poll()
 expect(seen).toEqual([[d,"lease",true]])
 expect(h.seen.reality).toEqual([]);expect(h.seen.wakes).toEqual([])
})
it("a broken timing sink does not interrupt ordinary delivery",async()=>{
 const h=harness(true,undefined,()=>{throw new Error("diagnostic failure")});await h.backend.mount(OWNER)
 const e=signal(1);h.setEvents([{...e,event:{...e.event,rr_delivery:{experience:e.experience}}}])
 await h.backend.poll();expect(h.seen.reality).toHaveLength(1)
})
