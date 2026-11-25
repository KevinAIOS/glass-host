import {describe, expect, it} from "bun:test"
import {CodeCamera} from "../code-camera"
import type {ApiSlot} from "../code-api"
import {exampleConfig, FakeClock, MemoryKv, OWNER, SLUG} from "./fake-hub"
import {harness} from "./harness"

const slot: ApiSlot = {owner: OWNER, slug: SLUG, config: exampleConfig(), mount: null, askInFlight: 0, current: () => null}
function camera(take?: (signal: AbortSignal) => Promise<{photo_ref: string}>) {
  const kv = new MemoryKv(), clock = new FakeClock()
  let shots = 0, released = 0
  const deps = {kv, now: clock.now, available: async () => true, permitted: async () => true, release: async () => {released++},
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    take: async (_owner: string, request: {signal: AbortSignal}) => {shots++; return take ? take(request.signal) : {photo_ref: `pho_${shots}`, width: 640, height: 480}}}
  return {kv, clock, deps, cam: new CodeCamera(deps), shots: () => shots, released: () => released}
}
const hang = (signal: AbortSignal) => new Promise<{photo_ref: string}>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), {code: "OPERATION_CANCELLED"}))))

describe("CodeCamera: intent photos", () => {
  it("captures one intent once; a repeat (even after a restart) returns the same result", async () => {
    const c = camera()
    const first = await c.cam.capture(slot, {intent_id: "frame/1"})
    expect(first).toMatchObject({intent_id: "frame/1", state: "captured", photo_ref: "pho_1", width: 640})
    expect(await c.cam.capture(slot, {intent_id: "frame/1"})).toEqual(first)
    const restarted = new CodeCamera(c.deps)
    expect(await restarted.capture(slot, {intent_id: "frame/1"})).toEqual(first)
    expect(restarted.status(slot, "frame/1")).toEqual(first)
    expect(c.shots()).toBe(1)
  })
  it("a different intent while one is capturing is CAMERA_BUSY; the same intent shares the capture", async () => {
    const c = camera(hang)
    const pending = c.cam.capture(slot, {intent_id: "a"})
    await Promise.resolve()
    const shared = c.cam.capture(slot, {intent_id: "a"})
    await expect(c.cam.capture(slot, {intent_id: "b"})).rejects.toMatchObject({code: "CAMERA_BUSY"})
    expect(c.cam.status(slot, "a")).toEqual({intent_id: "a", state: "pending"})
    const cancelled = await c.cam.cancel(slot, "a")
    expect(cancelled).toEqual({intent_id: "a", state: "cancelled"})
    expect(await pending).toEqual(cancelled)
    expect(await shared).toEqual(cancelled)
    expect(c.released()).toBe(1)
    expect(c.shots()).toBe(1)
  })
  it("a pending intent orphaned by a restart becomes failed, never a second photo", async () => {
    const c = camera()
    c.kv.set(`aios.code.capture.v1:${SLUG}`, {x: {intent_id: "x", state: "pending", expires_at: c.clock.t + 1000}})
    expect(await c.cam.capture(slot, {intent_id: "x"})).toEqual({intent_id: "x", state: "failed", error: "INTERRUPTED"})
    expect(c.shots()).toBe(0)
  })
  it("refuses without the sensor-use permission or a connected camera; times out after 20 s", async () => {
    const denied = camera()
    denied.deps.permitted = async () => false
    await expect(new CodeCamera(denied.deps).capture(slot, {intent_id: "p"})).rejects.toMatchObject({code: "PERMISSION_DENIED"})
    const offline = camera()
    offline.deps.available = async () => false
    await expect(new CodeCamera(offline.deps).capture(slot, {intent_id: "p"})).rejects.toMatchObject({code: "CAMERA_UNAVAILABLE"})
    const slow = camera(hang)
    const result = slow.cam.capture(slot, {intent_id: "slow"})
    await slow.clock.advance(20_001)
    expect(await result).toEqual({intent_id: "slow", state: "failed", error: "CAPTURE_TIMEOUT"})
  })
  it("results expire after 24 h", async () => {
    const c = camera()
    await c.cam.capture(slot, {intent_id: "old"})
    c.clock.t += 24 * 3600_000 + 1
    expect(c.cam.status(slot, "old")).toBeNull()
  })
})

describe("session.camera / images / peer through the Host", () => {
  it("a handler captures by intent, uploads the photo and writes it as output evidence", async () => {
    const out: unknown[] = []
    const h = harness({onUnmount() {}, onSignal() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})}, onMount: async (_ev, s) => {
      const shot = await s.camera.capture({intent_id: "frame-photo/1", max_side: 1024})
      out.push(shot)
      out.push(await s.outputs.write("frame-photos", {type: "gallery"}, {expected_version: null, evidence: [{photo_ref: shot.photo_ref!}]}))
      out.push(await s.peer.send("photo.taken", {intent: "frame-photo/1"}))
    }}, exampleConfig({capabilities: [...exampleConfig().capabilities, "outputs"]}))
    h.mount()
    await h.clock.advance(50)
    expect(out[0]).toMatchObject({intent_id: "frame-photo/1", state: "captured", photo_ref: "pho_1"})
    expect(out[1]).toEqual({output_id: "out_frame-photos", version: "v_1", evidence_entry_ids: ["ent_frame-photos_1"]})
    const base = `/api/v1/phone/perception/experiences/${SLUG}/code`
    expect(h.hub.of(`${base}/images`, "POST")[0].body).toEqual({mount_id: "mount_1", image: "data:image/jpeg;base64,AAAA"})
    expect(h.hub.of(`${base}/assets/frame-photos`, "PUT")[0].body).toEqual({mount_id: "mount_1", output: {type: "gallery"}, expected_version: null, evidence: [{image_ref: "img_1"}]})
    expect(h.hub.of(`${base}/peer`, "POST")[0].body).toEqual({mount_id: "mount_1", topic: "photo.taken", body: {intent: "frame-photo/1"}})
    expect(out[2]).toEqual({ok: true})
  })
  it("peer messages from the server arrive as onPeer", async () => {
    const got: unknown[] = []
    const h = harness({onMount() {}, onUnmount() {}, onSignal() {}, onButton() {}, onTimer() {}, tools: {start_pot_step: () => ({})}, onPeer: ev => {got.push(ev.data)}},
      exampleConfig({phone: {package_name: OWNER, version: "0.6.0", digest: "a".repeat(64), handlers: ["mount", "unmount", "signal", "button", "timer", "tool", "peer"]}}))
    h.mount()
    h.host.hubCodeEvent(SLUG, {event_id: "cev_p", type: "peer", seq: 4, at_ms: 1, runtime: "server", installation: "0.6.0", data: {from: "server", topic: "digest", body: {n: 2}, sent_at_ms: 1}})
    await h.clock.advance(10)
    expect(got).toEqual([{from: "server", topic: "digest", body: {n: 2}, sent_at_ms: 1}])
  })
})
