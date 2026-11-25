import {createMMKV} from "react-native-mmkv"
import "react-native-get-random-values"
import {LocalPlatformIdentity, ServiceNotConfiguredError} from "./independent-services"

export const localIdentity = new LocalPlatformIdentity(createMMKV({id: "aios.glass.identity"}), () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
)
let activeMiniappAccount: string | null = null
export function setLocalMiniappAccount(userId: string | null) {
  activeMiniappAccount = userId ? `aios:${userId}` : null
}
export const currentMiniappAccount = () => activeMiniappAccount ?? localIdentity.get()
const unavailable = (service: string): Promise<never> => Promise.reject(new ServiceNotConfiguredError(service))
const subscribe = <T>(listeners: Set<(event: T) => void>, callback: (event: T) => void) => {
  listeners.add(callback)
  return () => {
    listeners.delete(callback)
  }
}
type Status = {status: "disconnected"; audioTransport: "none"}
type UpstreamServices = typeof import("../../modules/engine/src/services/CloudClientService").cloudClientService
type TranscriptCallback = Parameters<UpstreamServices["onTranscript"]>[0]
type TranslationCallback = Parameters<UpstreamServices["onTranslation"]>[0]
const statusListeners = new Set<(event: Status) => void>()
const transcriptListeners = new Set<TranscriptCallback>()
const translationListeners = new Set<TranslationCallback>()

/** AIOS build adapter for the inherited service seam. It never starts a Mentra client. */
export const cloudClientService = {
  init: () => {
    localIdentity.get()
  },
  stop: () => {},
  getMentraUserId: () => currentMiniappAccount(),
  resolveMentraUserId: async () => currentMiniappAccount(),
  getMiniappAuthToken: async () => null,
  isConnected: () => false,
  getStatus: (): Status => ({status: "disconnected", audioTransport: "none"}),
  onStatusChanged: (cb: (event: Status) => void) => subscribe(statusListeners, cb),
  onTranscript: (cb: TranscriptCallback) => subscribe(transcriptListeners, cb),
  onTranslation: (cb: TranslationCallback) => subscribe(translationListeners, cb),
  setSubscriptions: async (subscriptions: unknown[]) => {
    if (subscriptions.length) throw new ServiceNotConfiguredError("speech")
  },
  hasAudioSubscriptions: () => false,
  sendAudioFrame: () => {
    throw new ServiceNotConfiguredError("speech")
  },
  tts: {speak: () => unavailable("speech synthesis")},
  maps: {
    directions: () => unavailable("directions"),
    reverseGeocode: () => unavailable("reverse geocoding"),
    placeAutocomplete: () => unavailable("place search"),
    placeDetails: () => unavailable("place details"),
  },
}

// Keep the inherited method signatures checked even though Metro selects this
// implementation only for the independent Host build.
const checkedBridge: Pick<
  UpstreamServices,
  | "init"
  | "stop"
  | "getMentraUserId"
  | "resolveMentraUserId"
  | "isConnected"
  | "getStatus"
  | "onStatusChanged"
  | "onTranscript"
  | "onTranslation"
  | "setSubscriptions"
  | "hasAudioSubscriptions"
  | "sendAudioFrame"
  | "tts"
  | "maps"
> = cloudClientService
void checkedBridge
