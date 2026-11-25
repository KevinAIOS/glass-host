import type {PublicGlassesStatus} from "@mentra/bluetooth-sdk"
export interface GalleryAsset {
  name: string
  filePath: string
  size: number
  mime_type: string
  duration?: number
}
export interface DeviceGallery {
  start(): Promise<void>
  stop(): Promise<void>
  project(status: PublicGlassesStatus): void
  list(): Promise<GalleryAsset[]>
  sync(): Promise<void>
  cancel(): Promise<void>
}
