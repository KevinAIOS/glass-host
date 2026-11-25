import {x3Audio} from "./x3/audio"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import photoReceiver from "@mentra/bluetooth-sdk/photo-receiver"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import {LocalPhotoDelivery} from "../../modules/engine/src/services/LocalPhotoDelivery"
import {RoutedPhotoCoordinator} from "./routed-photo-coordinator"
import {RoutedVideoCoordinator, RoutedStreamCoordinator} from "./routed-media-coordinators"
import {createMMKV} from "react-native-mmkv"
import {MetaMediaController} from "../../../aios/adapters/meta/media-controller"
import {requireMetaNative} from "./meta-native"
import {mediaStore, mediaId} from "./media-native"
import {cameraAllowed, isMetaSelected} from "./meta-services"
import {Buffer} from "buffer"
import {MicStateCoordinator} from "../../modules/engine/src/services/MicStateCoordinatorCore"
import {HFP_WAIT_MS} from "./perception/sources"
import {getDeviceRoute, isX3Selected, subscribeDeviceRoute} from "./device-route"
import {legacyMicSettings} from "./legacy-mic-route"

// One set of owners for the Host and every local miniapp, backed by the same
// native device and status projection. No second camera/stream session manager.
export const localPhotoDelivery = new LocalPhotoDelivery(photoReceiver)
export const phonePhotoCoordinator = new RoutedPhotoCoordinator(
  BluetoothSdk,
  () => useGlassesStore.getState().connection,
  localPhotoDelivery,
)
export const phoneVideoCoordinator = new RoutedVideoCoordinator(
  BluetoothSdk,
  () => useGlassesStore.getState().connection,
)
let streamStopReply: Awaited<ReturnType<typeof BluetoothSdk.stopStream>> | undefined
export function takeStreamStopReply() {
  const reply = streamStopReply
  streamStopReply = undefined
  return reply
}
export const phoneStreamCoordinator = new RoutedStreamCoordinator(
  {},
  {
    sdk: {
      startExternallyManagedStream: (params) => BluetoothSdk.startExternallyManagedStream(params),
      sendExternallyManagedStreamKeepAlive: (params) => BluetoothSdk.sendExternallyManagedStreamKeepAlive(params),
      stopStream: async () => (streamStopReply = await BluetoothSdk.stopStream()),
    },
    timers: BgTimer,
    linkSource: {
      isConnected: () => useGlassesStore.getState().connection.state === "connected",
      subscribe: (fn) => useGlassesStore.subscribe((s) => s.connection.state === "connected", fn),
    },
  },
)
export const micStateCoordinator = new MicStateCoordinator({
  updateBluetoothSettings: settings => BluetoothSdk.updateBluetoothSettings(legacyMicSettings(getDeviceRoute(), settings, x3Audio.configured())),
}, BgTimer)
subscribeDeviceRoute(() => {
  if (!isX3Selected()) return
  micStateCoordinator.reset()
  // Close existing legacy input now; the debounced reset is independently guarded above.
  void BluetoothSdk.updateBluetoothSettings(legacyMicSettings("x3", {})).catch(error => console.warn("AIOS_MIC_ROUTE_STOP", String(error)))
})
export default micStateCoordinator

const mediaSettings = createMMKV({id: "aios.meta.media-settings"})
export const metaMedia = new MetaMediaController({
  native: {
    mediaStart: (owner, id, options) => requireMetaNative().mediaStart(owner, id, options),
    mediaWait: (owner, id) => requireMetaNative().mediaWait(owner, id),
    mediaStop: (owner, id, cancel) => requireMetaNative().mediaStop(owner, id, cancel),
    mediaKeepalive: (owner, id) => requireMetaNative().mediaKeepalive(owner, id),
    mediaAudio: (owner, id, data) => requireMetaNative().mediaAudio(owner, id, data),
    mediaSnapshot: () => requireMetaNative().mediaSnapshot(),
    cancel: owner => requireMetaNative().cancel(owner),
  },
  store: mediaStore, id: mediaId,
  loadSettings: () => { try { return JSON.parse(mediaSettings.getString("defaults") ?? "{}") } catch { return {} } },
  saveSettings: settings => mediaSettings.set("defaults", JSON.stringify(settings)),
  authorize: async audio => {
    if (!isMetaSelected()) throw new Error("NOT_CONNECTED")
    await cameraAllowed()
    if (audio) throw Object.assign(new Error("Meta video recording with glasses audio is not yet available"), {code: "UNSUPPORTED_OPERATION"})
    // Video-only DAT can coexist with the existing HFP microphone. Keep the
    // GlassFrameSource cold-start ordering and deadline without changing its
    // owners or audio route; native camera/media ownership still decides busy.
    const started = performance.now()
    while (performance.now() - started < HFP_WAIT_MS) {
      const mic = micStateCoordinator.requirements()
      if (!mic.pcm && !mic.lc3) break
      const route = BluetoothSdk.getSelectedBluetoothAudio()
      if (route.state === "recording" && typeof route.targetName === "string" && route.targetName) break
      await new Promise<void>(resolve => BgTimer.setTimeout(resolve, 100))
    }
  },
  microphone: (owner, enabled) => micStateCoordinator.setOwnerRequirements(`media:${owner}`, {pcm: enabled, lc3: false}),
  listenPcm: fn => {
    const sub = BluetoothSdk.addListener("mic_pcm", event => {
      if (event.sampleRate === 16000 && event.channels === 1 && event.bitsPerSample === 16) fn(Buffer.from(event.pcm).toString("base64"))
    })
    return () => sub.remove()
  },
  interval: (fn, ms) => { const timer = BgTimer.setInterval(fn, ms); return () => BgTimer.clearInterval(timer) },
})
phoneVideoCoordinator.media = metaMedia
phoneStreamCoordinator.media = metaMedia
