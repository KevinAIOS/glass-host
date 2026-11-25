import type {MediaAsset} from "../../../../aios/platform/media-store"
import {
  MediaGateway,
  filterMedia,
  mediaCounts,
  mediaFilterFor,
  mediaSize,
  mediaSummary,
  shareMimeType,
  toMediaItems,
  type MediaStoreLike,
} from "./media"

const asset = (id: string, patch: Partial<MediaAsset> = {}): MediaAsset => ({
  id,
  owner: "aios.experience.demo",
  request_key: `req-${id}`,
  uri: `file:///aios-media/assets/${id}.jpg`,
  bytes: 1_500_000,
  mime_type: "image/jpeg",
  width: 4032,
  height: 3024,
  source: "native_photo",
  created_at: 1000,
  expires_at: 2000,
  device_id: "meta-1",
  sdk_version: "1.0.0",
  elapsed_ms: 10,
  frame_age_ms: 0,
  deleted: false,
  ...patch,
})

class FakeStore implements MediaStoreLike {
  assets: MediaAsset[] = []
  listeners = new Set<() => void>()
  fail = false
  removed: string[] = []
  async list() {
    if (this.fail) throw new Error("INDEX_UNREADABLE")
    return this.assets.map((a) => ({...a}))
  }
  async remove(id: string) {
    this.removed.push(id)
    this.assets = this.assets.map((a) => (a.id === id ? {...a, deleted: true} : a))
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  commit() {
    for (const listener of this.listeners) listener()
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test("store assets become Hub items: newest first, deleted ones dropped, videos told apart", () => {
  const items = toMediaItems([
    asset("old", {created_at: 100}),
    asset("gone", {created_at: 300, deleted: true}),
    asset("clip", {created_at: 200, mime_type: "video/mp4", uri: "file:///aios-media/assets/clip.mp4", source: "video_recording"}),
  ])
  expect(items.map((i) => i.id)).toEqual(["clip", "old"])
  expect(items[0]).toMatchObject({kind: "video", mimeType: "video/mp4", takenAt: 200, width: 4032, height: 3024})
  expect(items[1].kind).toBe("photo")
})

test("legacy inference frames stay out of the saved-photo album", () => {
  const items = toMediaItems([
    asset("saved"),
    asset("bus", {owner: "aios.perception.bus"}),
    asset("look", {owner: "aios.runtime.look.request-1"}),
  ])
  expect(items.map(i => i.id)).toEqual(["saved"])
})

test("filter, counts and the summary line follow the real items", () => {
  const items = toMediaItems([asset("a"), asset("b"), asset("v", {mime_type: "video/mp4"})])
  expect(filterMedia(items, "photo").map((i) => i.id)).toEqual(["a", "b"])
  expect(filterMedia(items, "video").map((i) => i.id)).toEqual(["v"])
  expect(filterMedia(items, "all").length).toBe(3)
  expect(mediaCounts(items)).toEqual({all: 3, photo: 2, video: 1})
  expect(mediaSummary(items)).toBe("2 张照片 · 1 段视频")
  expect(mediaSummary([])).toBe("还没有")
  expect(mediaFilterFor("视频")).toBe("video")
  expect(mediaFilterFor("不存在")).toBe("all")
})

test("sizes and share types are derived from the items", () => {
  expect(mediaSize(1_500_000)).toBe("1.4 MB")
  expect(mediaSize(640 * 1024)).toBe("640 KB")
  expect(mediaSize(10)).toBe("1 KB")
  const items = toMediaItems([asset("a"), asset("v", {mime_type: "video/mp4"})])
  expect(shareMimeType([items[0]])).toBe("image/jpeg")
  expect(shareMimeType(items)).toBe("*/*")
  expect(shareMimeType([])).toBe("*/*")
})

test("the gateway reads on first subscribe, re-reads on store commits and unwires with the last listener", async () => {
  const store = new FakeStore()
  store.assets = [asset("a")]
  const gateway = new MediaGateway(store)
  expect(gateway.snapshot()).toEqual({status: "loading", items: []})
  let changes = 0
  const off = gateway.subscribe(() => changes++)
  await tick()
  expect(gateway.snapshot().status).toBe("ready")
  expect(gateway.snapshot().items.map((i) => i.id)).toEqual(["a"])
  expect(store.listeners.size).toBe(1)
  store.assets = [asset("b", {created_at: 2000}), asset("a")]
  store.commit()
  await tick()
  expect(gateway.snapshot().items.map((i) => i.id)).toEqual(["b", "a"])
  expect(changes).toBeGreaterThanOrEqual(2)
  off()
  expect(store.listeners.size).toBe(0)
})

test("remove deletes through the store one by one and refreshes; a read failure keeps the last items", async () => {
  const store = new FakeStore()
  store.assets = [asset("a"), asset("b"), asset("c")]
  const gateway = new MediaGateway(store)
  const off = gateway.subscribe(() => {})
  await tick()
  await gateway.remove(["a", "c"])
  expect(store.removed).toEqual(["a", "c"])
  expect(gateway.snapshot().items.map((i) => i.id)).toEqual(["b"])
  store.fail = true
  await gateway.refresh()
  expect(gateway.snapshot()).toEqual({status: "error", items: gateway.snapshot().items})
  expect(gateway.snapshot().items.map((i) => i.id)).toEqual(["b"])
  off()
})
