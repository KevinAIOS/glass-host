import {setX3AudioContext, x3Audio} from "./x3/audio"
import {isX3Selected} from "./device-route"
import {DeviceRoutingPort, type DeviceRoute} from "../../../aios/platform/device-routing-port"
import {createPhoneX3Host} from "./x3/host"
import {confirmX3Glasses} from "./x3/confirmation"
import {MetaHostPort} from "../../../aios/adapters/meta/host-port"
import {mapInbound} from "../../../aios/adapters/mentra/events"
import {
  metaDevice,
  metaDeviceStorage,
  deviceRoutingStorage,
  isMetaSelected,
  setMetaPermissionSource,
} from "./meta-services"
import {mediaStore} from "./media-native"
import {requireMetaNative} from "./meta-native"
import {deviceSettings} from "./device-settings"
import {nativeDeviceDisplay} from "../../modules/engine/src/services/NativeDeviceDisplay"
import {startOtaService, stopOtaService} from "../../modules/engine/src/services/OtaService"
import {
  metaMedia,
  micStateCoordinator,
  phonePhotoCoordinator,
  phoneVideoCoordinator,
  phoneStreamCoordinator,
  takeStreamStopReply,
} from "./device-resources"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {NativeDeviceGallery} from "../../modules/engine/src/services/NativeDeviceGallery"
import deviceTransport from "@mentra/bluetooth-sdk/internal"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import photoReceiver from "@mentra/bluetooth-sdk/photo-receiver"
import {BluetoothSdk} from "@mentra/bluetooth-sdk"
import {createMMKV} from "react-native-mmkv"
import {PermissionsAndroid, Platform} from "react-native"
import {GlassPlatform} from "../../../aios/platform/facade"
import {NativeHostPort} from "../../../aios/adapters/mentra/host-port"
import {createDeviceStorage} from "./storage"
import {HostPermissions} from "./permissions"
import type {Permission} from "../../../aios/packages/glass-contract/src/index.js"

const consentStore = createMMKV({id: "aios.glass.permissions"})
function androidPermissions(id: Permission["id"]): import("react-native").Permission[] {
  if (Platform.OS !== "android") return []
  if (id === "aios.permission.microphone") return [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]
  if (["aios.permission.device", "aios.permission.input", "aios.permission.status"].includes(id))
    return Number(Platform.Version) >= 31
      ? [PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN, PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]
      : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION]
  // Camera/media are on the glasses or in app-private storage. Consent remains
  // required, but does not request unrelated access to the phone's photo library.
  return []
}
export const hostPermissions = new HostPermissions(
  {
    load: () => {
      try {
        const value: unknown = JSON.parse(consentStore.getString("consent") ?? "[]")
        return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
      } catch {
        return []
      }
    },
    save: (ids) => consentStore.set("consent", JSON.stringify(ids)),
  },
  {
    check: async (id) => {
      if (id === "aios.permission.camera" && isMetaSelected()) return await requireMetaNative().checkCameraPermission()
      return (await Promise.all(androidPermissions(id).map((p) => PermissionsAndroid.check(p)))).every(Boolean)
    },
    request: async (id) => {
      if (id === "aios.permission.camera" && isMetaSelected()) return requireMetaNative().requestCameraPermission()
      const required = androidPermissions(id)
      if (!required.length) return true
      const result = await PermissionsAndroid.requestMultiple(required)
      return required.every((p) => result[p] === PermissionsAndroid.RESULTS.GRANTED)
    },
  },
)
export async function allowDeviceAccess() {
  return hostPermissions.grant(["aios.permission.device", "aios.permission.input", "aios.permission.status"])
}
export async function refreshDeviceAccess() {
  await hostPermissions.refresh()
}
setMetaPermissionSource(() => hostPermissions.isGranted("aios.permission.camera"))
const mentraPort = new NativeHostPort(BluetoothSdk, createDeviceStorage(createMMKV({id: "aios.glass.host"})), {
  settings: deviceSettings,
  sendBridge: (payload) => deviceTransport.setSpeakerRoute(payload.type === "enable_i2s"),
  display: nativeDeviceDisplay,
  ota: {start: startOtaService, stop: stopOtaService},
  photoReceiver,
  store: useGlassesStore,
  photo: phonePhotoCoordinator,
  video: phoneVideoCoordinator,
  stream: phoneStreamCoordinator,
  takeStreamStopReply,
  microphone: micStateCoordinator,
  gallery: new NativeDeviceGallery(),
  streaming: {
    device: deviceTransport,
    timers: BgTimer,
    subscribeAck: (fn) => {
      const subscription = deviceTransport.addListener("keep_alive_ack", fn)
      return () => subscription.remove()
    },
  },
  permissions: () => hostPermissions.snapshot(),
})
const metaPort = new MetaHostPort(
  metaDevice,
  mediaStore,
  metaDeviceStorage,
  () => hostPermissions.snapshot(),
  (owner, request, hd) => phonePhotoCoordinator.captureMeta(owner, request, hd),
  {
    configure: (enabled, encoding) => micStateCoordinator.setOwnerRequirements("aios.glass.host", {
      pcm: enabled && encoding === "pcm_s16le", lc3: enabled && encoding === "lc3",
    }),
    listen: (emit) => {
      const header = {schema_version: 1 as const, device_session: "meta-audio", generation: 1, sequence: 1, timestamp: 0, correlation_id: null}
      const subscriptions = [
        deviceTransport.addListener("mic_pcm", data => {
          const event = mapInbound({source: "pcm", data}, header)
          if (event.ok) emit({name: event.value.name, payload: event.value.payload} as import("../../../aios/platform/facade").EventBody)
        }),
        deviceTransport.addListener("mic_lc3", data => {
          const event = mapInbound({source: "lc3", data}, header)
          if (event.ok) emit({name: event.value.name, payload: event.value.payload} as import("../../../aios/platform/facade").EventBody)
        }),
      ]
      return () => subscriptions.forEach(s => s.remove())
    },
  },
  metaMedia,
)
export const x3Host = createPhoneX3Host(() => hostPermissions.snapshot(), confirmX3Glasses,
  error => console.warn("AIOS_X3_CLEANUP", String(error)), hostPermissions.subscribe)
export const hostPlatform = new GlassPlatform(
  new DeviceRoutingPort<DeviceRoute>({mentra: mentraPort, meta: metaPort, x3: x3Host.port}, deviceRoutingStorage),
)
hostPlatform.subscribe(() => {
  if (!isMetaSelected()) return
  const state = hostPlatform.getSnapshot()
  useGlassesStore.getState().setGlassesInfo({
    deviceModel: "Ray-Ban Meta",
    connection:
      state.connection.state === "connected"
        ? {state: "connected", fullyBooted: state.connection.ready}
        : {state: "disconnected"},
  })
})

// The paired classic audio peer is associated with this authenticated BLE device.
setX3AudioContext(() => {
  const state = hostPlatform.getSnapshot(), native = x3Host.controller.snapshot(), permissions = hostPermissions.snapshot()
  return {selected: isX3Selected(), deviceId: state.device?.profile === "aios.device.rayneo-x3-pro" ? state.device.id : undefined,
    name: state.device?.name,
    nativeId: native?.device.id, session: x3Host.controller.identity(), connected: state.connection.state === "connected" && !!native && !!x3Host.controller.identity(),
    permitted: ["aios.permission.device", "aios.permission.microphone", "aios.permission.speaker"].every(id =>
      permissions.some(permission => permission.id === id && permission.scope === "host" && permission.state === "granted"))}
})
hostPlatform.subscribe(() => x3Audio.reconcile())
