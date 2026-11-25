import {expect, test} from "bun:test"
import {createPhoneX3Display, x3SupportsRequest} from "./display"
import type {PlatformSnapshot} from "../../../../aios/platform/facade"
import type {X3Snapshot} from "../../../../aios/adapters/x3/snapshot"
import type {X3Event} from "../../../../aios/adapters/x3/wire"
import {SemanticInput} from "../../../modules/engine/src/services/SemanticInput"
import {HostPermissions} from "../permissions"
function setup(hostPermissions?: HostPermissions) {
  let selected = true, session: unknown = {}, focus = "app"
  const platform: PlatformSnapshot = {device: {id: "x3-ble", name: "X3", profile: "aios.device.rayneo-x3-pro"},
    connection: {state: "connected", ready: true}, capabilities: [], permissions: []}
  const permissions = ["device", "display", "input"].map(id => ({id: `aios.permission.${id}`, scope: "host", state: "granted"})) as PlatformSnapshot["permissions"]
  const state: X3Snapshot = {protocol: 1, device: {id: "native", name: "X3"},
    capabilities: {displayScene: true, displayText: true, input: true, camera: true, microphone: false, speaker: false, fullDuplex: false},
    display: {profileId: "aios-x3-text-v1", width: 640, height: 480, fontSizePx: 32, lineHeightPx: 40,
      fontFamily: "sans-serif", maxTextElements: 8, fontMetrics: {top: -34, ascent: -30, descent: 8, bottom: 9,
        latinAdvancePx: 24, cjkAdvancePx: 32, hiraganaAdvancePx: 32, katakanaAdvancePx: 32, koreanAdvancePx: 32,
        cyrillicAdvancePx: 24, glyphWidths: Object.fromEntries(Array.from({length: 95}, (_, i) => [String.fromCharCode(32+i), 16]))}}}
  const listeners = new Set<(e: X3Event) => void>(), events: Record<string, unknown>[] = [], writes: string[] = []
  const permissionListeners = new Set<() => void>()
  let clearWait: Promise<void> | undefined
  let sceneWait: Promise<void> | undefined
  const display = createPhoneX3Display({selected: () => selected, platform: () => platform,
    permissions: () => hostPermissions ? hostPermissions.snapshot() : permissions,
    subscribePermissions: listener => hostPermissions ? hostPermissions.subscribe(listener) : (() => {
      permissionListeners.add(listener); return () => {permissionListeners.delete(listener)}
    })(),
    report: () => {},
    focus: () => focus, now: () => 1000, forward: (_stream, event) => events.push(event), controller: {
      identity: () => session, snapshot: () => structuredClone(state),
      request: async (op, value) => {writes.push(op); if (op === "display.clear") await clearWait; else await sceneWait; return {submitted: true, sceneEpoch: value.sceneEpoch}},
      onEvent: listener => {listeners.add(listener); return () => {listeners.delete(listener)}},
    }})
  const tap = () => {for (const listener of listeners) listener({v: 1, kind: "event", session: "wire", sequence: 1,
    name: "input", payload: {appId: "app", view: "main", sceneEpoch: 1, type: "tap"}})}
  return {display, platform, state, permissions, events, writes, listeners, tap, clearWait: (wait: Promise<void>) => {clearWait = wait},
    sceneWait: (wait: Promise<void>) => {sceneWait = wait},
    notifyPermissions: () => {for (const listener of permissionListeners) listener()}, permissionListeners,
    select: (value: boolean) => {selected = value}, reconnect: () => {session = {}}, focus: (value: string) => {focus = value}}
}
const frame = {view: "main", scene: {appId: "app", view: "main", sceneEpoch: 0, removed: [],
  elements: [{id: "script", type: "text", box: {x: 0, y: 0, w: 640, h: 480}, text: "你好"}]}}

test("real HostPermissions revoke clears X3 without revoking unrelated consent or waiting for BLE", async () => {
  let saved: string[] = []
  const permissions = new HostPermissions({load: () => saved, save: ids => {saved = ids}},
    {check: async () => true, request: async () => true})
  await permissions.grant(["aios.permission.device", "aios.permission.display", "aios.permission.input", "aios.permission.camera"])
  const f = setup(permissions); f.display.start(); await f.display.output.output(frame)
  let release!: () => void
  f.clearWait(new Promise<void>(resolve => {release = resolve}))
  permissions.revoke(["aios.permission.display"])
  expect(saved).not.toContain("aios.permission.display")
  expect(saved).toContain("aios.permission.device")
  expect(saved).toContain("aios.permission.camera")
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  f.tap(); expect(f.events).toHaveLength(0)
  await expect(f.display.output.output(frame)).rejects.toThrow("not_ready")
  await permissions.refresh()
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  await permissions.grant(["aios.permission.display"])
  f.tap(); expect(f.events).toHaveLength(0)
  release()
  await f.display.output.output(frame)
  expect(f.writes.at(-1)).toBe("display.scene")
  await f.display.stop()
})

test("HostPermissions refresh propagates simulated environment permission loss to display", async () => {
  let displayAllowed = true
  const permissions = new HostPermissions({load: () => [], save: () => {}}, {
    check: async id => id !== "aios.permission.display" || displayAllowed,
    request: async () => true,
  })
  await permissions.grant(["aios.permission.device", "aios.permission.display", "aios.permission.input"])
  const f = setup(permissions); f.display.start(); await f.display.output.output(frame)
  displayAllowed = false
  await permissions.refresh()
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  expect(f.display.capabilities().hasDisplay).toBe(false)
  f.tap(); expect(f.events).toHaveLength(0)
  await f.display.stop()
})

test("subscription allowlist rejects mixed PCM/transcription/sensor requests and object bypass", () => {
  expect(x3SupportsRequest("miniapp_subscribe", {subscriptions: ["aios_semantic_action", "aios_input_focus"]})).toBe(true)
  expect(x3SupportsRequest("miniapp_subscribe", {streams: []})).toBe(true)
  for (const stream of ["audio_chunk", "audio_chunk:lc3", "transcription:en-US", "vad", "accel_data", "location_update", {stream: "touch_event"}])
    expect(x3SupportsRequest("miniapp_subscribe", {subscriptions: ["touch_event", stream]})).toBe(false)
  expect(x3SupportsRequest("miniapp_subscribe")).toBe(false)
  expect(x3SupportsRequest("miniapp_speaker_stream_open")).toBe(false)
  expect(x3SupportsRequest("miniapp_render")).toBe(true)
})

test("requires runtime, selected connected X3, capabilities and current host consent", async () => {
  const f = setup()
  expect(f.display.capabilities().hasDisplay).toBe(false)
  const stop = f.display.start()
  expect(f.display.capabilities().display?.maxTextElements).toBe(8)
  expect(f.display.capabilities().hasMicrophone).toBe(false)
  for (const deny of [() => f.select(false), () => {f.platform.connection = {state: "disconnected"}},
    () => {f.permissions[1].state = "denied"}, () => {f.state.capabilities.displayScene = false}]) {
    f.select(true); f.platform.connection = {state: "connected", ready: true}; f.permissions[1].state = "granted"; f.state.capabilities.displayScene = true
    deny(); await expect(f.display.output.output(frame)).rejects.toThrow("not_ready")
  }
  expect(f.writes).toHaveLength(0); stop()
})

test("profile cache survives copied snapshots and updates for actual changed metrics", () => {
  const f = setup(); f.display.start()
  const profile = f.display.displayProfile()
  expect(f.display.displayProfile()).toBe(profile)
  expect(profile?.fontMetrics.glyphWidths.get("A")).toBe(16)
  expect(profile?.fontMetrics.renderFormula(16)).toBe(16)
  f.state.display!.fontMetrics.glyphWidths.A = 20
  expect(f.display.displayProfile()).not.toBe(profile)
  f.select(false); expect(f.display.displayProfile()).toBeUndefined()
})

test("focused current scene becomes semantic input; stop/restart, revoked input and reconnect reject old touch", async () => {
  const f = setup(), stop = f.display.start()
  await f.display.output.output(frame); f.tap()
  expect(f.events).toHaveLength(1)
  const semantic = new SemanticInput(() => 1000)
  expect(semantic.accept("touch_event", f.events[0])[0].action).toBe("activate")
  f.focus("other"); f.tap(); expect(f.events).toHaveLength(1)
  f.focus("app"); f.permissions[2].state = "denied"; f.tap(); expect(f.events).toHaveLength(1)
  f.permissions[2].state = "granted"; f.reconnect(); f.tap(); expect(f.events).toHaveLength(1)
  stop(); expect(f.listeners.size).toBe(0)
  const stopAgain = f.display.start(); f.tap(); expect(f.events).toHaveLength(1)
  stopAgain()
})


test("stop disables input immediately, awaits bounded controller clear, and rejects changed identity", async () => {
  const f = setup(); f.display.start(); await f.display.output.output(frame)
  let finish!: () => void
  f.clearWait(new Promise<void>(resolve => {finish = resolve}))
  const stopping = f.display.stop()
  expect(f.listeners.size).toBe(0)
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  f.tap(); expect(f.events).toHaveLength(0)
  await expect(f.display.output.output(frame)).rejects.toThrow("not_ready")
  f.reconnect(); finish()
  await expect(stopping).rejects.toThrow("device_changed")
  // A repeated stop cannot send a late clear to the replacement connection.
  await f.display.stop()
  expect(f.writes).toEqual(["display.scene", "display.clear"])
})

test("stopping while deselected does not clear another device", async () => {
  const f = setup(); f.display.start(); f.select(false)
  await f.display.stop()
  expect(f.writes).toHaveLength(0)
  expect(f.listeners.size).toBe(0)
})

test("revoking display consent clears once and regrant cannot revive old scene input", async () => {
  const f = setup(); const stop = f.display.start(); await f.display.output.output(frame)
  f.permissions[1].state = "denied"; f.notifyPermissions(); f.notifyPermissions()
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  f.permissions[1].state = "granted"; f.notifyPermissions(); f.tap()
  expect(f.events).toHaveLength(0)
  stop(); expect(f.permissionListeners.size).toBe(0)
})

test("permission cleanup cannot clear a replacement connection or another selected device", async () => {
  for (const change of ["reconnect", "deselect"] as const) {
    const f = setup(); f.display.start(); await f.display.output.output(frame)
    if (change === "reconnect") f.reconnect(); else f.select(false)
    f.permissions[1].state = "denied"; f.notifyPermissions()
    expect(f.writes).toEqual(["display.scene"])
  }
})

test("late scene acknowledgement after revoke and regrant cannot restore input ownership", async () => {
  const f = setup(); f.display.start()
  let finish!: () => void
  f.sceneWait(new Promise<void>(resolve => {finish = resolve}))
  const pending = f.display.output.output(frame)
  f.permissions[1].state = "denied"; f.notifyPermissions()
  f.permissions[1].state = "granted"; f.notifyPermissions()
  finish()
  await expect(pending).rejects.toThrow("device_changed")
  f.tap(); expect(f.events).toHaveLength(0)
  expect(f.writes).toEqual(["display.scene", "display.clear"])
  await f.display.output.output(frame)
  expect(f.writes.at(-1)).toBe("display.scene")
})

test("camera capability is fixed JPEG only, independent of display grant and requires host camera consent", () => {
  const f = setup(); f.display.start()
  expect(f.display.capabilities().hasCamera).toBe(false)
  f.permissions.push({id: "aios.permission.camera", scope: "host", state: "granted"})
  f.permissions[1].state = "denied"
  expect(f.display.capabilities().hasDisplay).toBe(false)
  expect(f.display.capabilities().camera).toEqual({resolution: {width: 640, height: 480}, video: {canRecord: false, canStream: false}})
  f.state.capabilities.camera = false
  expect(f.display.capabilities().hasCamera).toBe(false)
  expect(x3SupportsRequest("miniapp_photo")).toBe(true)
  expect(x3SupportsRequest("miniapp_photo_read")).toBe(true)
  for (const operation of ["miniapp_camera_warm_up", "miniapp_video_recording_start", "miniapp_speak", "miniapp_camera_fov"])
    expect(x3SupportsRequest(operation)).toBe(false)
})
