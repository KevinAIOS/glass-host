import {BluetoothSdk} from "@mentra/bluetooth-sdk"
import {useGlassesStore} from "../stores/glasses"
import {useGallerySyncStore} from "../stores/gallerySync"
import GlobalEventEmitter from "../utils/GlobalEventEmitter"
import {gallerySyncService} from "./asg/gallerySyncService"
import {gallerySettingsService} from "./asg/gallerySettingsService"
import {localStorageService} from "./asg/localStorageService"
import {asgCameraApi} from "./asg/asgCameraApi"
import type {DeviceGallery} from "./DeviceGallery"
import {applyDeviceStatusIfChanged} from "./DeviceStatusProjection"
/** AIOS device Host ownership for the inherited Gallery v1/v2/v3 pipeline. */
export class NativeDeviceGallery implements DeviceGallery {
  private subs: {remove(): void}[] = []
  private generation = 0
  async start() {
    if (this.subs.length) return
    const generation = ++this.generation
    // App-private media is the default; exporting to the phone library needs
    // a separate explicit opt-in in the later Gallery workflow.
    await gallerySettingsService.setAutoSaveToCameraRoll(false)
    if (generation !== this.generation) return
    this.subs.push(
      BluetoothSdk.addListener("hotspot_status_change", (event) => {
        const enabled = event.state === "enabled"
        const localIp = enabled ? event.localIp : ""
        asgCameraApi.setServer(localIp || "localhost", 8089)
        GlobalEventEmitter.emit("hotspot_status_change", {
          enabled,
          ssid: enabled ? event.ssid : "",
          password: enabled ? event.password : "",
          local_ip: localIp,
        })
      }),
      BluetoothSdk.addListener("hotspot_error", (event) => {
        GlobalEventEmitter.emit("hotspot_error", {error_message: event.errorMessage, timestamp: event.timestamp})
      }),
      BluetoothSdk.addListener("gallery_status", (event) => {
        GlobalEventEmitter.emit("gallery_status", {
          photos: event.photos,
          videos: event.videos,
          total: event.total,
          has_content: event.hasContent,
          camera_busy: event.cameraBusy,
        })
      }),
    )
    gallerySyncService.initialize()
  }
  async stop() {
    this.generation++
    this.subs.splice(0).forEach((s) => s.remove())
    await gallerySyncService.cancelSync()
    gallerySyncService.cleanup()
    asgCameraApi.setServer("localhost", 8089)
    useGlassesStore.getState().reset()
  }
  project(status: Parameters<DeviceGallery["project"]>[0]) {
    applyDeviceStatusIfChanged(useGlassesStore.getState(), status)
  }
  async list() {
    return Object.values(await localStorageService.getDownloadedFiles())
  }
  async sync() {
    await gallerySyncService.startSync()
    if (useGallerySyncStore.getState().syncState === "error") throw {code: "service_unavailable"}
  }
  async cancel() {
    await gallerySyncService.cancelSync()
  }
}
