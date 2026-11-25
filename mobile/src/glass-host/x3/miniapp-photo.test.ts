import {expect, test} from "bun:test"
import {createX3MiniappPhotoReader, withX3CameraPermission, type X3MiniappPhotoContext} from "./miniapp-photo"
import {HostPermissions} from "../permissions"
import type {MediaAsset} from "../../../../aios/platform/media-store"

const asset = {id: "asset", owner: "app", source: "native_photo", mime_type: "image/jpeg", device_id: "native", bytes: 100} as MediaAsset
function fixture() {
  let context: X3MiniappPhotoContext = {active: true, selected: true, session: {},
    platform: {device: {id: "ble", profile: "aios.device.rayneo-x3-pro", name: "X3"}, connection: {state: "connected", ready: true}, capabilities: [], permissions: []},
    permissions: ["device", "camera"].map(id => ({id: `aios.permission.${id}`, scope: "host", state: "granted"})) as X3MiniappPhotoContext["permissions"],
    snapshot: {protocol: 1, device: {id: "native", name: "X3"}, capabilities: {camera: true, displayText: true, displayScene: true, input: true, microphone: false, speaker: false, fullDuplex: false}}}
  let bytesRead = 0, currentAsset = asset, during = () => {}
  const listeners = new Set<() => void>()
  const read = createX3MiniappPhotoReader({subscribePermissions: fn => {listeners.add(fn); return () => {listeners.delete(fn)}}, context: () => context, read: async (_owner, _id, _offset, _length, validate) => {
    validate(currentAsset); bytesRead++; during(); validate(currentAsset); return {base64: "AA=="}
  }})
  return {read, notify: () => {for (const fn of listeners) fn()}, listeners, count: () => bytesRead, setAsset: (value: MediaAsset) => {currentAsset = value}, during: (fn: () => void) => {during = fn},
    update: (value: Partial<X3MiniappPhotoContext>) => {context = {...context, ...value}}}
}
test("owned fixed JPEG can be read; wrong owner/source/native UUID rejected before bytes", async () => {
  const f = fixture(); expect(await f.read("app", "asset", 0, 48)).toEqual({base64: "AA=="})
  for (const patch of [{owner: "other"}, {source: "simulated"}, {device_id: "other"}, {mime_type: "video/mp4"}]) {
    f.setAsset({...asset, ...patch} as MediaAsset)
    await expect(f.read("app", "asset", 0, 48)).rejects.toThrow("ASSET_NOT_FOUND")
  }
  expect(f.count()).toBe(1)
})
test("stop/revoke/switch/reconnect during local IO never returns late bytes", async () => {
  for (const change of [{active: false}, {selected: false}, {session: {}}, {permissions: []}] satisfies Partial<X3MiniappPhotoContext>[]) {
    const f = fixture(); f.during(() => f.update(change))
    await expect(f.read("app", "asset", 0, 48)).rejects.toThrow("PHOTO_NOT_AVAILABLE")
  }
  const f = fixture(); await expect(f.read("app", "asset", 0, 49153)).rejects.toThrow("INVALID_RANGE");expect(f.count()).toBe(0)
})
test("capture cancellation uses real permission subscription, ignores unrelated changes and removes listener", async () => {
  const p = new HostPermissions({load: () => [], save: () => {}}, {check: async () => true, request: async () => true})
  await p.grant(["aios.permission.device", "aios.permission.camera"])
  let listeners = 0, finish!: () => void, signal!: AbortSignal
  const ports = {permissions: () => p.snapshot(), subscribe: (fn: () => void) => {listeners++;const off = p.subscribe(fn);return () => {listeners--;off()}}}
  const pending = withX3CameraPermission(ports, undefined, async value => {signal = value;await new Promise<void>(resolve => {finish = resolve});return "saved"})
  p.revoke(["aios.permission.microphone"]);expect(signal.aborted).toBe(false)
  p.revoke(["aios.permission.camera"]);expect(signal.aborted).toBe(true)
  await p.grant(["aios.permission.camera"]);finish()
  await expect(pending).rejects.toThrow("PERMISSION_DENIED");expect(listeners).toBe(0)
  expect(await withX3CameraPermission(ports, undefined, async value => {expect(value.aborted).toBe(false);return "new"})).toBe("new")
  expect(listeners).toBe(0)
})
test("permission observers see committed state and cannot throw through old consent operations", async () => {
  const p = new HostPermissions({load: () => [], save: () => {}}, {check: async () => true, request: async () => true})
  let state: string | undefined
  p.subscribe(() => {throw Error("observer")})
  const off = p.subscribe(() => {state = p.snapshot().find(x => x.id === "aios.permission.camera")?.state})
  expect(await p.grant(["aios.permission.camera"])).toBe(true);expect(state).toBe("granted")
  p.revoke(["aios.permission.camera"]);expect(state).toBe("denied");off()
})

test("revocation then regrant during IO cannot revive old read and listener is released", async () => {
  const f = fixture()
  f.during(() => {f.update({active: false}); f.notify(); f.update({active: true}); f.notify()})
  await expect(f.read("app", "asset", 0, 48)).rejects.toThrow("PHOTO_NOT_AVAILABLE")
  expect(f.listeners.size).toBe(0)
})
