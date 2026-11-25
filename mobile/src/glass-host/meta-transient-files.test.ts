import {afterEach, describe, expect, test} from "bun:test"
import {mkdtemp, mkdir, lstat, readFile, rename, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {fileURLToPath, pathToFileURL} from "node:url"
import {META_FRAME_OWNER, MetaTransientFrames, type MetaTransientFramePorts} from "./meta-transient-frames"
import {createMetaTransientFrameFiles, type MetaFrameFilesystem} from "./meta-transient-files"

const id = `perception-frame-${"a".repeat(32)}`
const otherId = `perception-frame-${"b".repeat(32)}`
const temporaryRoots: string[] = []
afterEach(async () => {for (const path of temporaryRoots.splice(0)) await rm(path, {recursive: true, force: true})})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aios-transient-files-"))
  temporaryRoots.push(root)
  const events: {operation: string; uri?: string; from?: string; to?: string}[] = []
  const filesystem: MetaFrameFilesystem = {
    async makeDirectoryAsync(uri) {events.push({operation: "mkdir", uri}); await mkdir(fileURLToPath(uri), {recursive: true})},
    async getInfoAsync(uri) {
      events.push({operation: "info", uri})
      try {const info = await lstat(fileURLToPath(uri)); return {exists: true, isDirectory: info.isDirectory(), size: info.size}}
      catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") return {exists: false}; throw error}
    },
    async moveAsync({from, to}) {events.push({operation: "move", from, to}); await rename(fileURLToPath(from), fileURLToPath(to))},
    async deleteAsync(uri) {events.push({operation: "delete", uri}); await rm(fileURLToPath(uri), {force: true})},
  }
  const documentDirectory = pathToFileURL(root).href + "/"
  const files = createMetaTransientFrameFiles(documentDirectory, filesystem)
  return {root, documentDirectory, events, filesystem, files,
    write: async (uri: string, value: string) => {await mkdir(fileURLToPath(new URL(".", uri)), {recursive: true}); await writeFile(fileURLToPath(uri), value)},
    read: (uri: string) => readFile(fileURLToPath(uri), "utf8")}
}

describe("Real filesystem ports for transient perception frames", () => {
  test("keeps exact existing staging and asset roots and prefixed jpg names", async () => {
    const f = await fixture()
    expect(f.files.stageUri(id)).toBe(`${f.documentDirectory}aios-meta-capture/${id}.jpg`)
    expect(f.files.assetUri(id)).toBe(`${f.documentDirectory}aios-media/assets/${id}.jpg`)
    expect(createMetaTransientFrameFiles(f.documentDirectory.slice(0, -1), f.filesystem).stageUri(id)).toBe(f.files.stageUri(id))
  })
  test("rejects missing document directory", () => {
    expect(() => createMetaTransientFrameFiles(null, {} as MetaFrameFilesystem)).toThrow("STORAGE_ERROR")
  })
  test("rejects traversal and persistent media ids before filesystem access", async () => {
    const f = await fixture()
    for (const invalid of ["../outside", "a".repeat(32), id + "/..", id.toUpperCase(), id + ".jpg"]) {
      await expect(f.files.reserve(invalid)).rejects.toThrow("INVALID_REQUEST")
      await expect(f.files.remove(invalid)).rejects.toThrow("INVALID_REQUEST")
    }
    expect(f.events).toEqual([])
  })
  test("reserve without capture creates no placeholder and can be retried", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.files.reserve(id)
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).exists).toBe(false)
    expect((await f.filesystem.getInfoAsync(f.files.assetUri(id))).exists).toBe(false)
  })
  for (const location of ["stageUri", "assetUri"] as const) test(`reserve collision preserves prior ${location} file`, async () => {
    const f = await fixture()
    const uri = f.files[location](id)
    await f.write(uri, "existing-photo")
    await expect(f.files.reserve(id)).rejects.toThrow("DUPLICATE_REQUEST")
    expect(await f.read(uri)).toBe("existing-photo")
    expect(f.events.filter(e => ["move", "delete"].includes(e.operation))).toEqual([])
  })
  test("reserve rejects a colliding directory without deleting it", async () => {
    const f = await fixture()
    await mkdir(fileURLToPath(f.files.stageUri(id)), {recursive: true})
    await expect(f.files.reserve(id)).rejects.toThrow("DUPLICATE_REQUEST")
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).isDirectory).toBe(true)
  })
  test("valid JPEG moves staging to assets with identical bytes", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.write(f.files.stageUri(id), "jpeg")
    expect(await f.files.retain(id, f.files.stageUri(id), 4)).toBe(f.files.assetUri(id))
    expect(await f.read(f.files.assetUri(id))).toBe("jpeg")
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).exists).toBe(false)
  })
  test("accepts Native file:/ normalization but rejects a foreign path", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.write(f.files.stageUri(id), "jpeg")
    const alternate = f.files.stageUri(id).replace(/^file:\/\//, "file:")
    expect(await f.files.retain(id, alternate, 4)).toBe(f.files.assetUri(id))
    const foreign = pathToFileURL(join(f.root, "outside.jpg")).href
    await f.write(foreign, "private")
    await expect(f.files.retain(otherId, foreign, 7)).rejects.toThrow("UNOWNED_CAPTURE")
    expect(await f.read(foreign)).toBe("private")
  })
  test("actual byte mismatch prevents move", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.write(f.files.stageUri(id), "jpeg")
    await expect(f.files.retain(id, f.files.stageUri(id), 5)).rejects.toThrow("INVALID_CAPTURE_BYTES")
    expect(await f.read(f.files.stageUri(id))).toBe("jpeg")
    expect(f.events.some(e => e.operation === "move")).toBe(false)
  })
  test("rejects missing and directory staging files", async () => {
    const f = await fixture()
    await f.files.reserve(id)
    await expect(f.files.retain(id, f.files.stageUri(id), 4)).rejects.toThrow("INVALID_CAPTURE_BYTES")
    await mkdir(fileURLToPath(f.files.stageUri(id)))
    const size = (await f.filesystem.getInfoAsync(f.files.stageUri(id))).size!
    await expect(f.files.retain(id, f.files.stageUri(id), size)).rejects.toThrow("INVALID_CAPTURE_BYTES")
  })
  test("rejects invalid expected byte values before move", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.write(f.files.stageUri(id), "jpeg")
    for (const invalid of [0, -1, 0.5, NaN, 5_000_001])
      await expect(f.files.retain(id, f.files.stageUri(id), invalid)).rejects.toThrow("INVALID_CAPTURE_BYTES")
    expect(f.events.some(e => e.operation === "move")).toBe(false)
  })
  test("a target created after reserve is not replaced or deleted", async () => {
    const f = await fixture()
    await f.files.reserve(id)
    await f.write(f.files.stageUri(id), "fresh-jpeg"); await f.write(f.files.assetUri(id), "existing-photo")
    await expect(f.files.retain(id, f.files.stageUri(id), 10)).rejects.toThrow("DUPLICATE_REQUEST")
    expect(await f.read(f.files.assetUri(id))).toBe("existing-photo")
    expect(await f.read(f.files.stageUri(id))).toBe("fresh-jpeg")
    expect(f.events.some(e => ["move", "delete"].includes(e.operation))).toBe(false)
    await f.files.remove(id)
    expect(await f.read(f.files.assetUri(id))).toBe("existing-photo")
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).exists).toBe(false)
  })
  test("detects destination corruption after move", async () => {
    const f = await fixture()
    const corruptFs = {...f.filesystem, async moveAsync(value: {from: string; to: string}) {
      await f.filesystem.moveAsync(value); await writeFile(fileURLToPath(value.to), "corrupt")
    }}
    const files = createMetaTransientFrameFiles(f.documentDirectory, corruptFs)
    await files.reserve(id); await f.write(files.stageUri(id), "jpeg")
    await expect(files.retain(id, files.stageUri(id), 4)).rejects.toThrow("INVALID_CAPTURE_BYTES")
    await files.remove(id)
    expect((await f.filesystem.getInfoAsync(files.assetUri(id))).exists).toBe(false)
  })
  test("deletes only two exact jpg paths; neighbors and mp4 remain", async () => {
    const f = await fixture()
    await f.files.reserve(id); await f.write(f.files.stageUri(id), "jpeg")
    await f.files.retain(id, f.files.stageUri(id), 4)
    for (const uri of [f.files.stageUri(id), f.files.stageUri(otherId), f.files.assetUri(otherId), f.files.stageUri(id).replace(/jpg$/, "mp4")]) await f.write(uri, "keep")
    await f.files.remove(id)
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).exists).toBe(false)
    expect((await f.filesystem.getInfoAsync(f.files.assetUri(id))).exists).toBe(false)
    for (const uri of [f.files.stageUri(otherId), f.files.assetUri(otherId), f.files.stageUri(id).replace(/jpg$/, "mp4")]) expect(await f.read(uri)).toBe("keep")
    expect(f.events.filter(e => e.operation === "delete").map(e => e.uri)).toEqual([f.files.stageUri(id), f.files.assetUri(id)])
  })
  test("helper refuses unregistered discard; registered capture uses these real files", async () => {
    const f = await fixture()
    await f.write(f.files.assetUri(otherId), "foreign-photo")
    let nativeCalls = 0
    const ports: MetaTransientFramePorts = {...f.files, now: () => performance.now(), id: () => "a".repeat(32),
      guard: async () => "fake-device", error: error => {throw error}, capture: async (_owner, frameId) => {
        nativeCalls++; await f.write(f.files.stageUri(frameId), "jpeg")
        return {uri: f.files.stageUri(frameId), bytes: 4, width: 1, height: 1, source: "video_frame", device_id: "fake-device", sdk_version: "1.0.0", elapsed_ms: 0, frame_age_ms: 0, frame_capture_elapsed_ms: 0}
      }}
    const helper = new MetaTransientFrames(ports)
    await helper.discard(META_FRAME_OWNER, otherId)
    expect(await f.read(f.files.assetUri(otherId))).toBe("foreign-photo")
    expect(f.events.some(e => e.operation === "delete")).toBe(false)
    const photo = await helper.capture(META_FRAME_OWNER, "real-files-only")
    expect(nativeCalls).toBe(1)
    expect(await f.read(photo.uri)).toBe("jpeg")
    await helper.discard(META_FRAME_OWNER, photo.id)
    expect((await f.filesystem.getInfoAsync(photo.uri)).exists).toBe(false)
    expect(await f.read(f.files.assetUri(otherId))).toBe("foreign-photo")
  })
  test("helper reserve collision never invokes Native or removes previous file", async () => {
    const f = await fixture()
    await f.write(f.files.stageUri(id), "existing-photo")
    let nativeCalls = 0
    const helper = new MetaTransientFrames({...f.files, now: () => performance.now(), id: () => "a".repeat(32), guard: async () => "fake-device", error: error => {throw error}, capture: async () => {nativeCalls++; throw Error("unexpected Native")}})
    await expect(helper.capture(META_FRAME_OWNER, "collision")).rejects.toThrow("DUPLICATE_REQUEST")
    expect(nativeCalls).toBe(0)
    expect(await f.read(f.files.stageUri(id))).toBe("existing-photo")
    expect(f.events.some(e => e.operation === "delete")).toBe(false)
  })
  test("helper cleans own staging after retain collision and preserves old asset", async () => {
    const f = await fixture()
    const helper = new MetaTransientFrames({...f.files, now: () => performance.now(), id: () => "a".repeat(32),
      guard: async () => "fake-device", error: error => {throw error}, capture: async (_owner, frameId) => {
        await f.write(f.files.stageUri(frameId), "jpeg")
        await f.write(f.files.assetUri(frameId), "older-asset")
        return {uri: f.files.stageUri(frameId), bytes: 4, width: 1, height: 1, source: "video_frame", device_id: "fake-device", sdk_version: "1.0.0", elapsed_ms: 0, frame_age_ms: 0, frame_capture_elapsed_ms: 0}
      }})
    await expect(helper.capture(META_FRAME_OWNER, "late-collision")).rejects.toThrow("DUPLICATE_REQUEST")
    expect(await f.read(f.files.assetUri(id))).toBe("older-asset")
    expect((await f.filesystem.getInfoAsync(f.files.stageUri(id))).exists).toBe(false)
    expect(f.events.filter(e => e.operation === "delete").map(e => e.uri)).toEqual([f.files.stageUri(id)])
  })
  test("failed owned asset deletion remains retryable; success clears provenance", async () => {
    const f = await fixture()
    let failAssetDelete = true
    const filesystem = {...f.filesystem, async deleteAsync(uri: string, options: {idempotent: boolean}) {
      if (uri === f.files.assetUri(id) && failAssetDelete) {failAssetDelete = false; throw Error("FAKE_DELETE_FAILED")}
      return f.filesystem.deleteAsync(uri, options)
    }}
    const files = createMetaTransientFrameFiles(f.documentDirectory, filesystem)
    await files.reserve(id); await f.write(files.stageUri(id), "jpeg")
    await files.retain(id, files.stageUri(id), 4)
    await expect(files.remove(id)).rejects.toThrow("FAKE_DELETE_FAILED")
    expect(await f.read(files.assetUri(id))).toBe("jpeg")
    await files.remove(id)
    expect((await f.filesystem.getInfoAsync(files.assetUri(id))).exists).toBe(false)
    await f.write(files.assetUri(id), "unowned-after-cleanup")
    await files.remove(id)
    expect(await f.read(files.assetUri(id))).toBe("unowned-after-cleanup")
  })
})
