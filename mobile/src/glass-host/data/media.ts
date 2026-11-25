/**
 * AIOS 拍的照片: the photos and videos AIOS itself captured through the
 * glasses. They live in the legacy media store (aios/platform/media-store),
 * the same durable, on-phone store the old MediaPanel reads — this file only
 * adapts it for the Hub. The Meta AI gallery is not reachable through the SDK
 * (aios/adapters/meta/host-port.ts, `metaApiLimits.gallery`), so nothing here
 * imports, syncs or deletes on the glasses.
 *
 * No react-native import: the mapping, filtering and the gateway are plain
 * TypeScript so they run under `bun test`. `media-host.ts` wires the real store.
 */
import {useSyncExternalStore} from "react"
import {isTransientMediaOwner, type MediaAsset} from "../../../../aios/platform/media-store"

export type MediaKind = "photo" | "video"
export type MediaFilter = "all" | MediaKind
export type MediaItem = {
  id: string
  kind: MediaKind
  uri: string
  mimeType: MediaAsset["mime_type"]
  bytes: number
  /** Epoch ms of the capture. */
  takenAt: number
  width: number
  height: number
}
export type MediaSnapshot = {
  status: "loading" | "ready" | "error"
  /** Newest first. */
  items: MediaItem[]
}

/** The slice of the legacy MediaStore the Hub needs. */
export interface MediaStoreLike {
  list(): Promise<MediaAsset[]>
  remove(id: string): Promise<void>
  subscribe(listener: () => void): () => void
}

export const MEDIA_FILTERS: {id: MediaFilter; label: string}[] = [
  {id: "all", label: "全部"},
  {id: "photo", label: "照片"},
  {id: "video", label: "视频"},
]
export const mediaFilterFor = (label: string): MediaFilter => MEDIA_FILTERS.find((f) => f.label === label)?.id ?? "all"

export const mediaKind = (mimeType: string): MediaKind => (mimeType.startsWith("video/") ? "video" : "photo")

export function toMediaItem(asset: MediaAsset): MediaItem {
  return {
    id: asset.id,
    kind: mediaKind(asset.mime_type),
    uri: asset.uri,
    mimeType: asset.mime_type,
    bytes: asset.bytes,
    takenAt: asset.created_at,
    width: asset.width,
    height: asset.height,
  }
}
/** Saved live assets only, newest first. Old inference frames are not album entries. */
export function toMediaItems(assets: MediaAsset[]): MediaItem[] {
  return assets
    .filter((a) => !a.deleted && !isTransientMediaOwner(a.owner))
    .map(toMediaItem)
    .sort((a, b) => b.takenAt - a.takenAt)
}
export function filterMedia(items: MediaItem[], filter: MediaFilter): MediaItem[] {
  return filter === "all" ? items : items.filter((i) => i.kind === filter)
}
export function mediaCounts(items: MediaItem[]) {
  const photo = items.filter((i) => i.kind === "photo").length
  return {all: items.length, photo, video: items.length - photo}
}
/** 3 张照片 · 1 段视频 / 还没有 */
export function mediaSummary(items: MediaItem[]) {
  const n = mediaCounts(items)
  const parts = [n.photo ? `${n.photo} 张照片` : "", n.video ? `${n.video} 段视频` : ""].filter(Boolean)
  return parts.length ? parts.join(" · ") : "还没有"
}
/** 1.2 MB / 640 KB */
export function mediaSize(bytes: number) {
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
/** The MIME type a share sheet gets for a set of items. */
export function shareMimeType(items: MediaItem[]): string {
  if (!items.length) return "*/*"
  const first = items[0].mimeType
  return items.every((i) => i.mimeType === first) ? first : "*/*"
}

/**
 * Reads the store and re-reads on every commit it announces. The first
 * subscriber wires the store; the last one unwires it.
 */
export class MediaGateway {
  private state: MediaSnapshot = {status: "loading", items: []}
  private listeners = new Set<() => void>()
  private unwire: (() => void) | null = null
  private revision = 0
  constructor(private store: MediaStoreLike) {}
  snapshot = (): MediaSnapshot => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    if (!this.unwire) {
      this.unwire = this.store.subscribe(() => void this.refresh())
      void this.refresh()
    }
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size && this.unwire) {
        this.unwire()
        this.unwire = null
      }
    }
  }
  async refresh(): Promise<void> {
    const revision = ++this.revision
    try {
      const assets = await this.store.list()
      if (revision !== this.revision) return
      this.set({status: "ready", items: toMediaItems(assets)})
    } catch {
      if (revision !== this.revision) return
      this.set({status: "error", items: this.state.items})
    }
  }
  /** Deletes from the phone (file + pending deliveries), one at a time so a failure keeps the rest. */
  async remove(ids: string[]): Promise<void> {
    for (const id of ids) await this.store.remove(id)
    await this.refresh()
  }
  private set(next: MediaSnapshot) {
    this.state = next
    for (const listener of this.listeners) listener()
  }
}

/** The current media snapshot, re-rendering on every change. */
export function useMedia(gateway: MediaGateway): MediaSnapshot {
  return useSyncExternalStore(gateway.subscribe, gateway.snapshot, gateway.snapshot)
}
