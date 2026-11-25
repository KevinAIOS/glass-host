import {createMMKV} from "react-native-mmkv"
import * as fs from "expo-file-system/legacy"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {parseMetaPairing, type MetaDevice} from "../../../aios/adapters/meta/host-port"
import {requireMetaNative} from "./meta-native"
import {warmupMetaWithRate} from "./meta-warmup-rate"
import {metaFrameLowerBound} from "./meta-frame-time"
import {glassesAudioTarget, type RememberedGlasses} from "./meta-audio-target"
import {mediaStore, mediaId, readMediaChunk} from "./media-native"
import {cancelOwnedMetaPhoto, MetaPhotoOwnerRegistry, throwIfMetaPhotoCancelled} from "./meta-photo-cancel"
import {META_FRAME_OWNER, MetaTransientFrames, isMetaTransientFrameId} from "./meta-transient-frames"
import {createMetaTransientFrameFiles} from "./meta-transient-files"
import {isMetaSelected} from "./device-route"
export {deviceRoutingStorage, isMetaSelected} from "./device-route"

const routing = createMMKV({id: "aios.glass.device-route"})
const metaPhotoOwners = new MetaPhotoOwnerRegistry()
export const metaDeviceStorage = {
  load: () => routing.getString("meta-device") ?? null,
  save: (id: string | null) => {
    if (id) routing.set("meta-device", id)
    else routing.remove("meta-device")
  },
}
/** Last Bluetooth name DAT confirmed for the selected glasses (see glassesAudioTarget). */
const glassesNameStorage = {
  load: (): RememberedGlasses | null => {
    try {
      const value = JSON.parse(routing.getString("meta-audio-name") ?? "null")
      return typeof value?.id === "string" && typeof value?.name === "string" ? value : null
    } catch { return null }
  },
  save: (value: RememberedGlasses) => routing.set("meta-audio-name", JSON.stringify(value)),
}
const pairedMetaId = () => parseMetaPairing(metaDeviceStorage.load()).selected
const rememberedAudioName = () => {
  const remembered = glassesNameStorage.load()
  return remembered && remembered.id === pairedMetaId() ? remembered.name : null
}
let permissions: () => Promise<boolean> = async () => false
export function setMetaPermissionSource(source: () => Promise<boolean>) {
  permissions = source
}
export async function cameraAllowed() {
  if (!(await permissions()))
    throw Object.assign(new Error("PERMISSION_DENIED"), {code: "PERMISSION_DENIED"})
}
export const metaDevice: MetaDevice = {
  start: () => {
    // After an app restart the glasses' HFP microphone is often up before DAT reports them.
    BluetoothSdk.setSelectedBluetoothAudio(true, rememberedAudioName())
    return requireMetaNative().start()
  },
  snapshot: async () => {
    const state = await requireMetaNative().snapshot()
    // Audio uses Android Bluetooth, independently of DAT camera availability.
    // Identity still comes from the explicitly selected DAT device, never a generic headset.
    const selected = state.devices.find((d) => d.id === state.selected)
    if (isMetaSelected()) {
      // Wear first: a route change below starts capture at once, and must see the current wear state.
      // Off the head the glasses refuse call audio; native then waits for them.
      BluetoothSdk.setSelectedBluetoothWearState?.(selected?.donState ?? "unknown", selected?.hingeState ?? "unknown")
      const target = glassesAudioTarget(state, pairedMetaId(), glassesNameStorage.load())
      if (target.remember) glassesNameStorage.save(target.remember)
      BluetoothSdk.setSelectedBluetoothAudio(true, target.name)
    }
    return state
  },
  select: async (id) => {
    BluetoothSdk.setSelectedBluetoothAudio(true, null)
    await requireMetaNative().select(id)
    await metaDevice.snapshot()
  },
  reattach: async () => {
    const native = requireMetaNative()
    // A JS bundle can run on an older native build without it.
    const linked = typeof native.reattach === "function" ? await native.reattach() : false
    await metaDevice.snapshot()
    return linked
  },
  register: () => requireMetaNative().register(),
  cancel: (owner) => requireMetaNative().cancel(owner),
  warmup: async (owner, ms, signal, requestedFps) => {
    throwIfMetaPhotoCancelled(signal)
    await cameraAllowed()
    throwIfMetaPhotoCancelled(signal)
    metaPhotoOwners.started(owner)
    const rate = await warmupMetaWithRate(requireMetaNative(), owner, ms, requestedFps)
    console.info("AIOS_META_CAMERA_RATE", JSON.stringify(rate))
  },
  addListener: (name, fn) => requireMetaNative().addListener(name, fn),
}
export async function takeMetaPhoto(owner: string, request: string = mediaId(), hd = false, signal?: AbortSignal) {
  throwIfMetaPhotoCancelled(signal)
  await cameraAllowed()
  throwIfMetaPhotoCancelled(signal)
  if (!isMetaSelected()) throw Object.assign(new Error("NOT_CONNECTED"), {code: "NOT_CONNECTED"})
  let captureLowerBoundMs: number | undefined
  const asset = await mediaStore.capture(owner, request, async (id) => {
    throwIfMetaPhotoCancelled(signal)
    metaPhotoOwners.started(owner)
    const invokedAt = performance.now()
    const native = await requireMetaNative().capture(owner, id, hd ? "photo" : "snapshot")
    captureLowerBoundMs = metaFrameLowerBound(invokedAt, native.frame_capture_elapsed_ms, native.elapsed_ms)
    return native
  })
  // Internal provenance travels with this capture only; persistent assets and
  // idempotent replay do not acquire a fabricated current frame timestamp.
  return {...asset, ...(captureLowerBoundMs === undefined ? {} : {captureLowerBoundMs})}
}

// Bus JPEGs live only until read/diff/staging completes. Saved photos keep MediaStore.
const transientFrames = new MetaTransientFrames({
  ...createMetaTransientFrameFiles(fs.documentDirectory, fs),
  now: () => performance.now(), id: mediaId,
  guard: async () => {
    await cameraAllowed()
    if (!isMetaSelected()) throw Object.assign(new Error("NOT_CONNECTED"), {code: "NOT_CONNECTED"})
    const selected = pairedMetaId()
    if (!selected) throw Object.assign(new Error("NOT_CONNECTED"), {code: "NOT_CONNECTED"})
    return selected
  },
  capture: (owner, id) => {
    metaPhotoOwners.started(owner)
    return requireMetaNative().capture(owner, id, "snapshot")
  },
  error: error => console.warn("AIOS_TRANSIENT_FRAME_CLEANUP", String(error)),
  log: (event, detail) => console.info(event, JSON.stringify(detail)),
})

export const takeMetaPerceptionFrame = (owner: string, request: string, signal?: AbortSignal) =>
  transientFrames.capture(owner, request, signal)

/** Internal readers share the registered file; ordinary assets retain their original reader. */
export function withMetaPerceptionFile<T>(uri: string, read: () => Promise<T>): Promise<T> {
  const id = uri.slice(uri.lastIndexOf("/") + 1).replace(/\.jpg$/, "")
  return isMetaTransientFrameId(id) ? transientFrames.withFile(META_FRAME_OWNER, uri, read) : read()
}

export const discardMetaPerceptionFrame = (id: string, owner: string) => transientFrames.discard(owner, id)

export async function cancelMetaPhoto(owner: string, onNativeReleased?: () => void) {
  if (!isMetaSelected() && !metaPhotoOwners.has(owner)) {
    try {onNativeReleased?.()} catch { /* No Meta capture belongs to this owner. */ }
    return
  }
  await cancelOwnedMetaPhoto(owner, {
    cancelNative: value => metaPhotoOwners.cancelNative(value, current => requireMetaNative().cancel(current)),
    cancelCaptures: async value => {
      const results = await Promise.allSettled([transientFrames.cancelOwner(value), mediaStore.cancelCaptures(value)])
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
      if (errors.length) throw new AggregateError(errors.map(result => result.reason), "PHOTO_CLEANUP_FAILED")
    },
    onNativeReleased,
  })
}

export async function readMetaPhoto(owner: string, id: string, offset: number, length: number) {
  await cameraAllowed()
  return readMediaChunk(owner, id, offset, length)
}
