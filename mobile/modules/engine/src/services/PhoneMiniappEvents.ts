import {onSpeechState} from "./LocalSpeechState"
import {AudioIngress} from "./AudioIngress"
import {BgTimer} from "../utils/timers"
import {Platform} from "react-native"
import {Buffer} from "buffer"
import CrustModule from "@mentra/crust"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {PhoneNotificationEvent, PhoneNotificationDismissedEvent} from "@mentra/bluetooth-sdk/internal"
import localMiniappRuntime from "./LocalMiniappRuntime"

type PhoneEventMap = {
  phone_notification: PhoneNotificationEvent
  phone_notification_dismissed: PhoneNotificationDismissedEvent
}

export const audioIngress = new AudioIngress(
  (stream, data) => localMiniappRuntime.forwardEvent(stream, data),
  (fn) => BgTimer.setTimeout(fn, 20),
  (id) => BgTimer.clearTimeout(id),
)

let subscriptions: Array<{remove(): void}> = []

/** Phone-local legs inherited from MantleManager, with no account or audio uplink. */
export function startPhoneMiniappEvents(): void {
  if (subscriptions.length) return
  subscriptions.push({remove: onSpeechState((state) => localMiniappRuntime.forwardEvent("mic_health", state))})
  subscriptions.push(
    BluetoothSdk.addListener("mic_pcm", (event) => {
      audioIngress.push(
        "audio_chunk",
        {
          data: Buffer.from(event.pcm).toString("base64"),
          sampleRate: event.sampleRate,
          format: event.encoding,
          channels: event.channels,
          bitsPerSample: event.bitsPerSample,
        },
        event.pcm.byteLength,
      )
    }),
  )
  subscriptions.push(
    BluetoothSdk.addListener("mic_lc3", (event) =>
      audioIngress.push(
        "audio_chunk:lc3",
        {
          data: Buffer.from(event.lc3).toString("base64"),
          sampleRate: event.sampleRate,
          format: "lc3",
          channels: event.channels,
          frameDurationMs: event.frameDurationMs,
          frameSizeBytes: event.frameSizeBytes,
        },
        event.lc3.byteLength,
      ),
    ),
    BluetoothSdk.addListener("speaking_status", (event) =>
      localMiniappRuntime.forwardEvent("vad", {status: event.speaking}),
    ),
    BluetoothSdk.addListener("local_location", (event) => localMiniappRuntime.forwardEvent("location_update", event)),
    BluetoothSdk.addListener("mic_health", (event) => localMiniappRuntime.forwardEvent("mic_health", event)),
  )
  const posted = (event: PhoneEventMap["phone_notification"]) => {
    localMiniappRuntime.forwardEvent("phone_notification", {
      notificationId: String(event.notificationId ?? ""),
      app: String(event.app ?? "").trim(),
      title: String(event.title ?? "").trim(),
      content: String(event.content ?? "").trim(),
      priority: String(event.priority ?? ""),
      timestamp: Number(event.timestamp ?? 0),
      packageName: event.packageName,
    })
  }
  const dismissed = (event: PhoneEventMap["phone_notification_dismissed"]) => {
    localMiniappRuntime.forwardEvent("phone_notification_dismissed", {
      notificationId: event.notificationId,
      notificationKey: event.notificationKey,
      packageName: event.packageName,
      timestamp: event.timestamp ?? Date.now(),
    })
  }
  // Android receives notifications from Crust's OS listener; iOS from ANCS.
  // Selecting the authoritative source avoids forwarding an event twice.
  if (Platform.OS === "android") {
    const source = CrustModule as unknown as {
      addListener<K extends "phone_notification" | "phone_notification_dismissed">(
        name: K,
        fn: (event: PhoneEventMap[K]) => void,
      ): {remove(): void}
    }
    subscriptions.push(
      source.addListener("phone_notification", posted),
      source.addListener("phone_notification_dismissed", dismissed),
    )
  } else {
    subscriptions.push(
      BluetoothSdk.addListener("phone_notification", posted),
      BluetoothSdk.addListener("phone_notification_dismissed", dismissed),
    )
  }
}

export function stopPhoneMiniappEvents(): void {
  audioIngress.stop()
  for (const subscription of subscriptions.splice(0)) subscription.remove()
}
