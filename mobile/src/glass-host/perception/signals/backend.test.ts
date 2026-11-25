import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import {FixtureSubscriptionBackend, QUOTA} from "./backend"
import {SignalHub} from "./hub"
import {validateSubscription, validateSubscriptionEvent} from "../validate"
import type {Subscription, SubscriptionEvent, StateChanged} from "../contracts"

const fixture = (name: string): Subscription => {
  const doc = JSON.parse(readFileSync(new URL(`../fixtures/perception-valid/subscription/${name}.json`, import.meta.url).pathname, "utf8"))
  const result = validateSubscription(doc)
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}
const ALL = ["LOCATION", "MICROPHONE", "CALENDAR", "CAMERA"]

function harness() {
  let time = 1_790_000_000_000
  const timers: Array<{id: number; fn: () => void; at: number}> = []
  let next = 1
  const hub = new SignalHub(() => time)
  const backend = new FixtureSubscriptionBackend(hub, {
    setTimeout: (fn, ms) => {const id = next++; timers.push({id, fn, at: time + ms}); return id},
    clearTimeout: id => {const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1)},
  }, () => time)
  const events: Array<[string, SubscriptionEvent]> = []
  const changes: Array<[string, StateChanged]> = []
  backend.onEvent((owner, event) => events.push([owner, event]))
  backend.onStateChanged((owner, change) => changes.push([owner, change]))
  return {hub, backend, events, changes, setTime: (v: number) => {time = v}, advance: (ms: number) => {time += ms; const due = timers.filter(t => t.at <= time); for (const t of due) {timers.splice(timers.indexOf(t), 1); t.fn()}}}
}

test("entering the supermarket fires once, leaving re-arms it, and events pass the contract", async () => {
  const h = harness()
  const status = await h.backend.subscribe("shop", fixture("enter-supermarket"), {grantedManifestPermissions: ALL})
  expect(status).toMatchObject({ok: true, value: {subscription_id: "enter-supermarket", state: "active", kind: "signal", origin: "runtime"}})
  h.hub.setLocation({lat: 31.2304, lng: 121.4737, timestamp: 1})
  expect(h.events).toHaveLength(0)
  h.hub.setLocation({lat: 31.2355, lng: 121.4795, timestamp: 2})
  expect(h.events).toHaveLength(1)
  expect(h.events[0][0]).toBe("shop")
  expect(h.events[0][1]).toMatchObject({subscription_id: "enter-supermarket", kind: "signal", signals: {"place.category": "shopping.supermarket"}})
  expect(validateSubscriptionEvent(h.events[0][1]).ok).toBe(true)
  h.hub.set("glasses.battery", 50) // unrelated change: still inside, no second event
  expect(h.events).toHaveLength(1)
  h.hub.setLocation({lat: 31.2304, lng: 121.4737, timestamp: 3})
  h.hub.setLocation({lat: 31.2355, lng: 121.4795, timestamp: 4})
  expect(h.events).toHaveLength(2)
})

test("a hierarchical category plus a name match, and fire=leave on a geofence", async () => {
  const h = harness()
  await h.backend.subscribe("a", fixture("walmart-by-name"), {grantedManifestPermissions: ALL})
  await h.backend.subscribe("a", fixture("leave-office"), {grantedManifestPermissions: ALL})
  h.hub.setLocation({lat: 31.2304, lng: 121.4737, timestamp: 1}) // office: inside the fence, not shopping
  expect(h.events).toHaveLength(0)
  h.hub.setLocation({lat: 31.2355, lng: 121.4795, timestamp: 2}) // supermarket: walmart fires, office fence left
  expect(h.events.map(e => e[1].subscription_id).sort()).toEqual(["leave-office", "walmart"])
})

test("for_ms holds continuously, pause drops events and auto-resumes, quotas and duplicates are refused", async () => {
  const h = harness()
  await h.backend.subscribe("m", fixture("quiet-long-talk"), {grantedManifestPermissions: ALL})
  h.hub.set("calendar.in_meeting", true)
  h.hub.set("audio.user_speaking", true)
  h.advance(60_000); h.hub.set("glasses.battery", 90)
  expect(h.events).toHaveLength(0)
  h.hub.set("audio.user_speaking", false); h.hub.set("audio.user_speaking", true)
  h.advance(119_000); h.hub.set("glasses.battery", 89)
  expect(h.events).toHaveLength(0)
  h.advance(2_000); h.hub.set("glasses.battery", 88)
  expect(h.events).toHaveLength(1)
  const paused = await h.backend.pause("m", "long-talk-in-meeting", 600_000)
  expect(paused).toMatchObject({ok: true, value: {state: "paused", paused_until: expect.any(Number)}})
  expect(h.changes.at(-1)?.[1]).toMatchObject({from: "active", to: "paused", reason: "developer"})
  h.hub.set("audio.user_speaking", false); h.hub.set("audio.user_speaking", true); h.advance(200_000)
  expect(h.events).toHaveLength(1)
  h.advance(400_000)
  expect(h.changes.at(-1)?.[1]).toMatchObject({from: "paused", to: "active", reason: "pause_expired"})
  expect(h.backend.list("m")[0].state).toBe("active")
  expect(await h.backend.subscribe("m", fixture("quiet-long-talk"), {grantedManifestPermissions: ALL})).toMatchObject({ok: false, error: {code: "aios.error.duplicate_subscription"}})
  for (let i = 0; i < QUOTA.semanticPerExperience; i++) expect((await h.backend.subscribe("m", {schema_version: "v1alpha", id: `s${i}`, when: {kind: "semantic", text: "用户拿起了一瓶水"}}, {grantedManifestPermissions: ALL})).ok).toBe(true)
  expect(await h.backend.subscribe("m", {schema_version: "v1alpha", id: "s9", when: {kind: "semantic", text: "用户拿起了一瓶水"}}, {grantedManifestPermissions: ALL})).toMatchObject({ok: false, error: {code: "aios.error.quota_exceeded"}})
  expect(await h.backend.unsubscribe("m", "nope")).toMatchObject({ok: false, error: {code: "aios.error.not_found"}})
  h.backend.removeOwner("m")
  expect(h.backend.list("m")).toEqual([])
  expect(h.changes.at(-1)?.[1]).toMatchObject({to: "removed", reason: "experience_stopped"})
})

test("a subscription on a signal the Experience may not read is refused with the missing permission", async () => {
  const h = harness()
  const result = await h.backend.subscribe("x", fixture("enter-supermarket"), {grantedManifestPermissions: ["CAMERA"]})
  expect(result).toMatchObject({ok: false, error: {code: "aios.error.permission_denied", missing_permissions: ["aios.permission.location"]}})
})

test("time windows wrap midnight and `changes` fires only on a change", async () => {
  const h = harness()
  await h.backend.subscribe("t", {schema_version: "v1alpha", id: "night", when: {kind: "signal", expr: {signal: "time.local", op: "between", value: ["22:00", "06:00"]}}}, {grantedManifestPermissions: []})
  await h.backend.subscribe("t", {schema_version: "v1alpha", id: "head", when: {kind: "signal", expr: {signal: "head.position", op: "changes"}}}, {grantedManifestPermissions: ["aios.permission.motion"]})
  h.hub.set("time.local", "12:00"); h.hub.set("head.position", "up")
  expect(h.events.map(e => e[1].subscription_id)).toEqual([])
  h.hub.set("time.local", "23:30"); h.hub.set("head.position", "down")
  expect(h.events.map(e => e[1].subscription_id)).toEqual(["night", "head"])
  h.hub.set("time.local", "02:00"); h.hub.set("glasses.battery", 5)
  expect(h.events).toHaveLength(2)
})
