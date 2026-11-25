import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import ts from "typescript"
import {MetaHostPort, type MetaDevice} from "../../../aios/adapters/meta/host-port"
import {GlassPlatform} from "../../../aios/platform/facade"
import {MediaStore, type MediaAsset, type MediaIO} from "../../../aios/platform/media-store"
import {createCapabilityCatalog, type Permission} from "../../../aios/packages/glass-contract/src/index"
import {PerceptionBus, type PerceptionFrame} from "./perception/bus"
import {TINY_JPEG_BASE64} from "./perception/sources"

type Photo = MediaAsset & {captureLowerBoundMs?: number}
type Caps = {deviceId: string; connected: boolean; camera: boolean}
type SharedPorts = {
  now(): number; current(): boolean; capabilities(): Promise<Caps>; frame(): Promise<PerceptionFrame>
  store: MediaStore; write(id: string, frame: PerceptionFrame): Promise<{uri: string; bytes: number}>
}
type Coordinator = {
  takePhoto(owner: string, opts: {clientRequestId: string; size?: string; mode?: string}): Promise<{requestId: string; photoUrl: string}>
  takePerceptionFrame?(owner: string, request: string): Promise<{requestId: string; photoUrl: string}>
  captureMeta?(owner: string, request: string, hd?: boolean, signal?: AbortSignal): Promise<Photo>
  setSharedSnapshotSource?(source: (owner: string, request: string, signal?: AbortSignal) => Promise<Photo | undefined>): void
}
// Baseline snapshots are read-only inputs for the same red/green integration tests.
const sourceText = (relative: string) => readFileSync(process.env.AIOS_ROUTED_PHOTO_SOURCE_ROOT
  ? resolve(process.env.AIOS_ROUTED_PHOTO_SOURCE_ROOT, relative)
  : new URL(relative, import.meta.url), "utf8")

/** Actual routing code, real Bus/MediaStore/Host adapter; Native/filesystem are isolated ports. */
function fixture() {
  let at = 10_000, nextId = 0, nativeOwner: string | null = null, videoWanted = false
  let sdkSelected = "RB-1", allowed = true
  const caps: Caps = {deviceId: "RB-1", connected: true, camera: true}
  const nativeCalls: Array<{owner: string; hd: boolean}> = [], writes: string[] = [], removed: string[] = []
  let afterWrite: (() => void) | undefined
  let afterSave: (() => void) | undefined
  const io: MediaIO = {
    load: async () => null, save: async state => {
      if (state.assets.some(asset => asset.owner === "photo-user" && !asset.deleted)) afterSave?.()
    }, exists: async () => true, upload: async () => 200,
    importCapture: async (id) => `file:///private/aios-media/assets/${id}.jpg`,
    remove: async id => {removed.push(id)},
  }
  const store = new MediaStore(io, () => `asset-${++nextId}`)
  const takeMetaPhoto = async (owner: string, request: string, hd = false): Promise<Photo> => {
    nativeCalls.push({owner, hd})
    return store.capture(owner, request, async id => {
      if (nativeOwner !== null && nativeOwner !== owner) throw new Error("CAMERA_BUSY")
      return {uri: `file:///private/aios-meta-capture/${id}.jpg`, bytes: 123, width: 10, height: 10,
        source: hd ? "native_photo" : "video_frame", device_id: caps.deviceId, sdk_version: "1.0.0", elapsed_ms: 2, frame_age_ms: 10}
    }).then(asset => ({...asset, captureLowerBoundMs: at - 10}))
  }
  const takeMetaPerceptionFrame = async (owner: string) => {
    nativeCalls.push({owner, hd: false})
    if (nativeOwner !== null && nativeOwner !== owner) throw new Error("CAMERA_BUSY")
    const id = `perception-frame-${(++nextId).toString(16).padStart(32, "0")}`
    return {id, uri: `file:///private/aios-media/assets/${id}.jpg`, bytes: 123, width: 10, height: 10,
      source: "video_frame", device_id: caps.deviceId, sdk_version: "1.0.0", elapsed_ms: 2, frame_age_ms: 10, captureLowerBoundMs: at - 10}
  }
  class BaseCoordinator {takePhoto() {throw new Error("UNEXPECTED_MENTRA_CAPTURE")}}
  const source = ts.createSourceFile("routing.ts", sourceText("./routed-photo-coordinator.ts"), ts.ScriptTarget.Latest, true)
  const code = source.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(source)).join("\n")
  const compiled = ts.transpileModule(code, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}}).outputText.replace(/^export /gm, "")
  const bindings = {PhonePhotoCoordinator: BaseCoordinator, isMetaSelected: () => true, takeMetaPhoto, takeMetaPerceptionFrame,
    cancelMetaPhoto: async () => {}, metaDevice: {warmup: async () => {}}, mediaId: () => `request-${++nextId}`}
  const routing = new Function(...Object.keys(bindings), compiled + "return {RoutedPhotoCoordinator, saveSharedMetaSnapshot: typeof saveSharedMetaSnapshot === 'function' ? saveSharedMetaSnapshot : undefined};")(...Object.values(bindings)) as {
    RoutedPhotoCoordinator: new() => Coordinator
    saveSharedMetaSnapshot?: (ports: SharedPorts, owner: string, request: string, signal?: AbortSignal) => Promise<Photo>
  }
  const coordinator = new routing.RoutedPhotoCoordinator()
  const bus = new PerceptionBus({now: () => at, microphone: () => {}, error: () => {},
    videoWanted: wanted => {videoWanted = wanted},
    capture: async () => {
      nativeOwner = "aios.perception.bus"
      const request = `bus-${++nextId}`
      const photo = coordinator.takePerceptionFrame ? await coordinator.takePerceptionFrame("aios.perception.bus", request) : await coordinator.takePhoto("aios.perception.bus", {clientRequestId: request, size: "medium"})
      expect(photo.requestId).toBeTruthy()
      return {data: TINY_JPEG_BASE64, mimeType: "image/jpeg", monotonicMs: at - 10,
        captureLowerBoundMs: at - 10, deviceId: "RB-1", width: 10, height: 10}
    }})
  // Execute the actual Host wiring, without initializing its unrelated React Native services.
  const hostSource = ts.createSourceFile("host.ts", sourceText("./perception/host.ts"), ts.ScriptTarget.Latest, true)
  const hostClass = hostSource.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "PerceptionHost") as ts.ClassDeclaration
  const constructor = hostClass.members.find(ts.isConstructorDeclaration)
  const registration = constructor?.body?.statements.find(node => node.getText(hostSource).startsWith("phonePhotoCoordinator.setSharedSnapshotSource("))
  const host: {device: {capabilities(): Promise<Caps>} | null; bus: PerceptionBus; frames: {isHeld(): boolean}} = {
    device: {capabilities: async () => ({...caps})}, bus, frames: {isHeld: () => nativeOwner === "aios.perception.bus"},
  }
  if (registration) {
    const install = ts.transpileModule(`function install() {${registration.getText(hostSource)}}`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText
    const ports = {phonePhotoCoordinator: coordinator, saveSharedMetaSnapshot: routing.saveSharedMetaSnapshot,
      PERCEPTION_CAMERA_OWNER: "aios.perception.bus", isMetaSelected: () => true, now: () => at, mediaStore: store,
      failure: (message: string) => new Error(message), fs: {
        documentDirectory: "file:///private/", EncodingType: {Base64: "base64"}, makeDirectoryAsync: async () => {},
        writeAsStringAsync: async (uri: string, data: string) => {expect(data).toBe(TINY_JPEG_BASE64); writes.push(uri.split("/").at(-1)!.slice(0, -4)); afterWrite?.()},
        getInfoAsync: async () => ({exists: true, isDirectory: false, size: 123}),
      }}
    new Function(...Object.keys(ports), install + "return install;")(...Object.values(ports)).call(host)
  }
  const sdk: MetaDevice = {
    start: async () => {}, select: async id => {sdkSelected = id ?? ""}, register: async () => {},
    cancel: async () => {}, warmup: async () => {}, addListener: () => ({remove() {}}),
    snapshot: async () => ({registered: true, sdkVersion: "1.0.0", cameraPermission: true, selected: sdkSelected,
      devices: [{id: sdkSelected, name: "RB Meta", available: true, firmware: "test", compatibility: "COMPATIBLE"}]}),
  }
  const permissions = (): Permission[] => allowed ? [...new Set(createCapabilityCatalog().flatMap(c => c.permissions))]
    .map(id => ({id, scope: "host", state: "granted"})) : []
  const platformSource = ts.createSourceFile("platform.ts", sourceText("./platform.ts"), ts.ScriptTarget.Latest, true)
  let captureExpression = ""
  const findPort = (node: ts.Node) => {
    if (ts.isNewExpression(node) && node.expression.getText(platformSource) === "MetaHostPort") captureExpression = node.arguments![4].getText(platformSource)
    ts.forEachChild(node, findPort)
  }
  findPort(platformSource)
  const captureCode = ts.transpileModule(`const capture = ${captureExpression}`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText
  const capturePort = new Function("phonePhotoCoordinator", "takeMetaPhoto", captureCode + "return capture;")(coordinator, takeMetaPhoto) as (owner: string, request: string, hd: boolean) => Promise<Photo>
  const port = new MetaHostPort(sdk, store, {load: () => "RB-1", save: () => {}}, permissions, capturePort)
  const platform = new GlassPlatform(port)
  return {platform, coordinator, bus, store, nativeCalls, writes, removed, caps,
    owner: () => nativeOwner, deny: () => {allowed = false}, retire: () => {host.device = null},
    afterWrite: (fn: () => void) => {afterWrite = fn}, advance: (ms: number) => {at += ms},
    afterSave: (fn: () => void) => {afterSave = fn},
    warm: async () => {bus.subscribe({id: "guardian", video: {rule: {interval_ms: 250}, frame: () => true}}); await bus.tick()},
    capture: (size: "high" | "max" = "high") => platform.execute("aios.photo.capture", {size, save: true, sound: true, compression: "none"}),
  }
}

test("ordinary Host photo shares the running Bus frame and saves under the original request owner", async () => {
  const f = fixture(); await f.platform.start(); await f.warm()
  const before = f.nativeCalls.length
  const result = await f.capture()
  expect(result.ok).toBe(true)
  expect(f.nativeCalls.length).toBe(before)
  expect(f.owner()).toBe("aios.perception.bus")
  const own = await f.store.list("aios.glass.host")
  expect(own).toHaveLength(1)
  expect(own[0]).toMatchObject({owner: "aios.glass.host", source: "video_frame", device_id: "RB-1", frame_age_ms: 10})
  expect(own[0].request_key).toContain("aios-request-")
  expect(await f.store.list("aios.perception.bus")).toEqual([])
  expect(own[0].id).not.toStartWith("perception-frame-")
  expect(f.bus.has("guardian")).toBe(true)
})

test("Bus capture itself uses Native rather than recursively requesting its own in-flight frame", async () => {
  const f = fixture(); await f.warm()
  expect(f.nativeCalls).toEqual([{owner: "aios.perception.bus", hd: false}])
  expect(f.writes).toEqual([])
})

test("HD and a snapshot without an existing Bus demand retain the original Native routes", async () => {
  const f = fixture(); await f.platform.start()
  expect((await f.capture()).ok).toBe(true)
  expect(f.nativeCalls.at(-1)).toEqual({owner: "aios.glass.host", hd: false})
  await f.warm()
  expect((await f.capture("max")).ok).toBe(false)
  expect(f.nativeCalls.at(-1)).toEqual({owner: "aios.glass.host", hd: true})
})

test("revoked Host permission prevents the shared frame path", async () => {
  const f = fixture(); await f.platform.start(); await f.warm(); f.deny()
  const calls = f.nativeCalls.length
  expect(await f.capture()).toMatchObject({ok: false, error: {code: "aios.error.permission_denied"}})
  expect(f.writes).toEqual([]); expect(f.nativeCalls).toHaveLength(calls)
})

for (const reason of ["permission", "device", "binding", "age", "cancel"] as const) {
  test(`shared frame is rejected if ${reason} changes during saving, without touching the Bus owner`, async () => {
    const f = fixture(); await f.platform.start(); await f.warm()
    const abort = new AbortController()
    f.afterWrite(() => {
      if (reason === "permission") f.caps.camera = false
      if (reason === "device") f.caps.deviceId = "RB-2"
      if (reason === "binding") f.retire()
      if (reason === "age") f.advance(1001)
      if (reason === "cancel") abort.abort()
    })
    await expect(f.coordinator.captureMeta?.("photo-user", "request", false, abort.signal) ?? Promise.resolve())
      .rejects.toThrow(reason === "age" ? "LOOK_STALE_FRAME" : reason === "device" ? "GLASSES_IDENTITY_CHANGED" : reason === "permission" ? "PERMISSION_DENIED" : "OPERATION_CANCELLED")
    expect(await f.store.list("photo-user")).toEqual([])
    expect(f.removed.length).toBeGreaterThan(0)
    expect(f.owner()).toBe("aios.perception.bus"); expect(f.bus.has("guardian")).toBe(true)
  })
}

test("an unproven frame never receives a fabricated current capture timestamp", async () => {
  const f = fixture(); await f.warm()
  const frame = await f.bus.requestFrame()
  f.bus.requestFrame = async () => ({...frame, captureLowerBoundMs: undefined})
  await expect(f.coordinator.captureMeta?.("photo-user", "unproven") ?? Promise.resolve()).rejects.toThrow("LOOK_STALE_FRAME")
  expect(f.writes).toEqual([])
})

test("a repeated original owner/request reuses its saved asset without resampling or renewing provenance", async () => {
  const f = fixture(); await f.warm()
  const first = await f.coordinator.captureMeta?.("photo-user", "same")
  f.advance(2000)
  const second = await f.coordinator.captureMeta?.("photo-user", "same")
  expect(first?.id).toBeTruthy(); expect(second?.id).toBe(first?.id)
  expect(first?.captureLowerBoundMs).toBe(9990)
  expect(second?.captureLowerBoundMs).toBeUndefined()
  expect(f.writes).toHaveLength(1)
  expect(await f.store.list("other-user")).toEqual([])
})

test("a fresh saved photo survives a slow durable commit and reports its original capture time and actual age", async () => {
  const f = fixture(); await f.warm()
  const original = await f.bus.requestFrame()
  f.afterSave(() => f.advance(1500))
  const saved = await f.coordinator.captureMeta?.("photo-user", "slow-save")
  expect(saved?.captureLowerBoundMs).toBe(9990)
  expect(saved?.frame_age_ms).toBe(1510)
  expect((await f.store.list("photo-user"))).toHaveLength(1)
  // The model's live-frame gate still rejects this same old frame.
  f.bus.requestFrame = async () => original
  await expect(f.coordinator.captureMeta?.("another-user", "fresh-look") ?? Promise.resolve()).rejects.toThrow("LOOK_STALE_FRAME")
})

for (const reason of ["permission", "device", "cancel"] as const) {
  test(`a slow commit still rejects ${reason} changes and deletes the saved copy`, async () => {
    const f = fixture(); await f.warm(); const abort = new AbortController()
    f.afterSave(() => {
      f.advance(1500)
      if (reason === "permission") f.caps.camera = false
      if (reason === "device") f.caps.deviceId = "RB-2"
      if (reason === "cancel") abort.abort()
    })
    await expect(f.coordinator.captureMeta?.("photo-user", "slow-save", false, abort.signal) ?? Promise.resolve())
      .rejects.toThrow(reason === "device" ? "GLASSES_IDENTITY_CHANGED" : reason === "permission" ? "PERMISSION_DENIED" : "OPERATION_CANCELLED")
    expect(await f.store.list("photo-user")).toEqual([])
    expect(f.bus.has("guardian")).toBe(true)
  })
}
