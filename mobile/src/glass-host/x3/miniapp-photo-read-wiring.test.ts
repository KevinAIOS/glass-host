import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import {URL} from "node:url"
import ts from "typescript"
import {createX3MiniappPhotoReader, type X3MiniappPhotoContext} from "./miniapp-photo"

test("X3 read uses one owner-bound lookup and validates before/after bytes; legacy read keeps list", async () => {
  const source = ts.createSourceFile("media-native.ts", readFileSync(new URL("../media-native.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true)
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "readMediaChunk")!
  const code = ts.transpileModule(fn.getText(source), {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}}).outputText.replace(/^export /gm, "")
  const asset = {id: "id", owner: "app", uri: "file:///private/id.jpg", source: "native_photo", mime_type: "image/jpeg", device_id: "native", bytes: 3}
  let lookups = 0, lists = 0, reads = 0, changed = false
  const raw = new Function("mediaStore", "fs", code + ";return readMediaChunk")({
    get: async (id: string, owner: string) => {lookups++;return id === asset.id && owner === asset.owner ? asset : undefined},
    list: async () => {lists++;return [asset]},
  }, {EncodingType: {Base64: "base64"}, readAsStringAsync: async () => {reads++;changed = true;return "AAAA"}})
  let permit = true
  const context = {active: true, selected: true, session: {}, snapshot: {device: {id: "native"}, capabilities: {camera: true}},
    platform: {device: {id: "ble", profile: "aios.device.rayneo-x3-pro"}, connection: {state: "connected", ready: true}},
    permissions: ["camera", "device"].map(id => ({id: `aios.permission.${id}`, scope: "host", state: "granted"}))} as X3MiniappPhotoContext
  const read = createX3MiniappPhotoReader({subscribePermissions: () => () => {}, context: () => ({...context, active: permit || !changed}), read: raw})
  expect(await read("app", "id", 0, 3)).toEqual({base64: "AAAA", offset: 0, totalBytes: 3, done: true, mimeType: "image/jpeg"})
  expect([lookups, lists, reads]).toEqual([1, 0, 1])
  changed = false;permit = false
  await expect(read("app", "id", 0, 3)).rejects.toThrow("PHOTO_NOT_AVAILABLE")
  expect([lookups, lists, reads]).toEqual([2, 0, 2])
  await raw("app", "id", 0, 3)
  expect([lookups, lists, reads]).toEqual([2, 1, 3])
})
