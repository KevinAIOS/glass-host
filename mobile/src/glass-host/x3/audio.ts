import {createMMKV} from "react-native-mmkv"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {X3AudioRoute, type X3AudioBinding, type X3AudioContext, type X3AudioPeer} from "./audio-route"
export type {X3AudioPeer} from "./audio-route"
const storage = createMMKV({id: "aios.glass.x3-audio"})
let context: () => X3AudioContext = () => ({selected: false, connected: false, permitted: false})
// Optional feature lookup keeps an older installed native binary fail-closed.
const native = BluetoothSdk as typeof BluetoothSdk & {
  setSelectedX3BluetoothAudio?: (enabled: boolean, address: string | null, name: string | null) => void
  getBondedBluetoothAudioPeers?: () => Promise<X3AudioPeer[]>
}
export const x3Audio = new X3AudioRoute({
  context: () => context(),
  load: () => {try {const raw = storage.getString("binding"); return raw ? JSON.parse(raw) as X3AudioBinding : undefined} catch {return undefined}},
  save: value => storage.set("binding", JSON.stringify(value)),
  peers: () => native.getBondedBluetoothAudioPeers?.() ?? Promise.reject(new Error("请更新 AIOS 后选择音频设备")),
  configure: (enabled, address, name) => {
    if (!native.setSelectedX3BluetoothAudio) {if (enabled) throw new Error("X3_AUDIO_NATIVE_UNAVAILABLE"); return}
    native.setSelectedX3BluetoothAudio(enabled, address, name)
  },
  snapshot: () => native.getSelectedBluetoothAudio(),
})
export function setX3AudioContext(read: () => X3AudioContext) {context = read; x3Audio.reconcile()}
