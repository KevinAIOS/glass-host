import {x3Audio} from "./x3/audio"
import {acceptAiosRunState, getAiosRunState, isAiosPaused, withAiosAdmission} from "./aios-run-state"
import {Platform} from "react-native"
import {backgroundFetch} from "./background-fetch"
import type {RuntimeTimers} from "../../../aios/packages/runtime-client/src/index"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import {RuntimePhoneTraces} from "./runtime-phone-traces"
import {RuntimeOutputReceipts} from "./runtime-output-receipts"
import type {FormalOutput} from "../../../aios/packages/runtime-client/src/index"
import {NativeRuntimeVoice} from "./runtime-voice-native"
import {isX3Selected, subscribeDeviceRoute} from "./device-route"
import {createMMKV} from "react-native-mmkv"
import {RuntimeWorkbenchController, type ConnectorCredentials, type WorkbenchTiming} from "./runtime-workbench"
import {currentSession, onSessionChange} from "./data/account"
try {
  acceptAiosRunState(Platform.OS === "android" ? BluetoothSdk.getAiosRuntimeState() : {paused: false, generation: 0, phase: "running"})
} catch { /* An older binary fails closed; the existing UI can explain the missing build. */ }
if (Platform.OS === "android") BluetoothSdk.addListener("aios_pause_changed", acceptAiosRunState)
const store = createMMKV({id: "aios.glass.connector"})
const timingStore = createMMKV({id: "aios.glass.connection-timing"})
const traceStore = createMMKV({id: "aios.glass.phone-traces"})
let nativePhoneTraceSnapshot = ""
/** Reuse the existing diagnostic sampler; UI reads never poll the native bridge. */
export function latestNativePhoneTrace() {return nativePhoneTraceSnapshot}
const phoneTraces = new RuntimePhoneTraces({load: () => traceStore.getString("outbox.v1"),
  save: value => traceStore.set("outbox.v1", value)},
  async (sessionId, events) => {
    const abort = new AbortController()
    const timeout = BgTimer.setTimeout(() => abort.abort(), 3_000)
    try {return await runtimeWorkbench.gateway(`/api/v1/sessions/${encodeURIComponent(sessionId)}/trace/phone`, {schema_version: "v1", events}, "POST", abort.signal)}
    finally {BgTimer.clearTimeout(timeout)}
  },
  `phone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`)
const runtimeTimers: RuntimeTimers = {
  setTimeout: (callback, delay) => BgTimer.setTimeout(callback, delay),
  clearTimeout: handle => {if (handle !== undefined) BgTimer.clearTimeout(handle as number)},
}
const connectionTimings: WorkbenchTiming[] = []
export const runtimeWorkbench = new RuntimeWorkbenchController({
  fetch: (url, init) => withAiosAdmission(signal => backgroundFetch(url, {...init, signal}), init.signal), timers: runtimeTimers,
  phoneAccountToken: () => currentSession()?.token || undefined,
  inputMessageBound(utteranceId, sessionId, messageId) {
    phoneTraces.bindInput(utteranceId, sessionId, messageId)
    BluetoothSdk.bindRuntimeInputMessage?.(utteranceId, sessionId, messageId)
  },
  frameRunBound(traceId, sessionId, runId) {
    const sdk = BluetoothSdk as typeof BluetoothSdk & {bindRuntimeFrameTrace?: (traceId: string, sessionId: string, runId: string) => boolean}
    sdk.bindRuntimeFrameTrace?.(traceId, sessionId, runId)
  },
  inputRunBound(utteranceId, sessionId, runId) {
    const sdk = BluetoothSdk as typeof BluetoothSdk & {bindRuntimeInputTrace?: (utteranceId: string, sessionId: string, runId: string) => boolean}
    sdk.bindRuntimeInputTrace?.(utteranceId, sessionId, runId)
  },
  timing(event) {
    phoneTraces.timing(event)
    connectionTimings.push(event)
    if (connectionTimings.length > 128) connectionTimings.shift()
    timingStore.set("events.v1", JSON.stringify(connectionTimings))
  },
  storage: {
    load() {
      const raw = store.getString("connection.v1")
      if (!raw) return null
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== "object") throw new Error("保存的 AIOS 连接无效，请重新配对。")
      const record = value as Record<string, unknown>
      if (!["baseUrl", "token", "deviceId", "label"].every((key) => typeof record[key] === "string" && record[key]))
        throw new Error("保存的 AIOS 连接不完整，请重新配对。")
      return record as ConnectorCredentials
    },
    save(value) {
      if (value) store.set("connection.v1", JSON.stringify(value))
      else store.remove("connection.v1")
    },
  },
})
let connectorAccountId = currentSession()?.userId ?? null
let connectorAccountToken = currentSession()?.token ?? null
function clearNativeTrace() {
  nativePhoneTraceSnapshot = ""
  try {(BluetoothSdk as typeof BluetoothSdk & {clearRuntimeTraceAssociations?: () => boolean}).clearRuntimeTraceAssociations?.()} catch { /* Diagnostic only. */ }
}
onSessionChange((next) => {
  if (!next || (connectorAccountId && connectorAccountId !== next.userId)) clearNativeTrace()
  const previousId = connectorAccountId
  const previousToken = connectorAccountToken
  if (!next || (previousId && previousId !== next.userId)) phoneTraces.clear()
  connectorAccountId = next?.userId ?? null
  connectorAccountToken = next?.token ?? null
  if (previousId && previousId !== connectorAccountId) {
    void runtimeWorkbench.disconnect().catch((error) => runtimeWorkbench.reportError(error))
  } else if (previousId && previousToken !== connectorAccountToken) {
    void runtimeWorkbench.phoneAccountChanged().catch((error) => runtimeWorkbench.reportError(error))
  } else if (!previousId && connectorAccountId) {
    // 登录: a Gateway paired earlier connects again on its own now that the
    // phone can prove who it is (restore() is a no-op while already connected).
    if (!isAiosPaused()) void runtimeWorkbench.restore()
  }
})

// Microphone capture starts only from the explicit phone action.
let receiptsEnabled = false
const outputReceipts = new RuntimeOutputReceipts(
  (receipt) => runtimeWorkbench.gateway("/v1/connector/output-receipts", receipt),
  () => runtimeWorkbench.reportError(new Error("播报状态尚未同步到 AIOS；本地播放记录已保留。")),
)
/**
 * Display-only outputs (the interrupt gate said "show, don't speak") go to the
 * glasses display when there is one. Meta glasses have no display, so nothing
 * is shown there and the text stays in the conversation history. The display
 * manager is loaded lazily so this module stays importable without native code.
 */
const RUNTIME_DISPLAY_OWNER = "aios.runtime.voice"
function displayOnGlasses(text: string) {
  const trimmed = text.trim()
  if (!trimmed || isAiosPaused() || isX3Selected()) return
  const generation = getAiosRunState().generation
  void import("../../modules/engine/src/services/LocalDisplayManager")
    .then(({default: localDisplayManager}) => {
      if (isAiosPaused() || isX3Selected() || generation !== getAiosRunState().generation) return
      localDisplayManager.request(RUNTIME_DISPLAY_OWNER, {layout: {layoutType: "text_wall", text: trimmed.slice(0, 2000)}, durationMs: 15_000}, (result) => {
        if (result.status !== "displayed") console.info("AIOS_D21_DISPLAY_ONLY", {status: result.status, reason: (result as {reason?: string}).reason})
      })
    })
    .catch((error) => runtimeWorkbench.reportError(error))
}
/**
 * The glasses have no screen and the user chose 「发到手机」: a silent phone notification
 * titled with the Experience, so it is never read aloud and never lost.
 */
function notifyOnPhone(output: FormalOutput) {
  const text = output.text.trim()
  if (!text || isAiosPaused()) return
  const snapshot = runtimeWorkbench.getSnapshot()
  const title = snapshot.sessions.find((session) => session.session_id === output.session_id)?.title || "AIOS"
  const generation = getAiosRunState().generation
  void import("expo-notifications")
    .then(async (Notifications) => {
      if (isAiosPaused() || generation !== getAiosRunState().generation) return
      const permission = await Notifications.getPermissionsAsync()
      if (!permission.granted && !(await Notifications.requestPermissionsAsync()).granted) {
        throw new Error("没有通知权限，这条已存在「刚才没打扰你的」里。")
      }
      if (isAiosPaused() || generation !== getAiosRunState().generation) return
      await Notifications.scheduleNotificationAsync({content: {title: title.slice(0, 40), body: text.slice(0, 500), sound: false}, trigger: null})
    })
    .catch((error) => runtimeWorkbench.reportError(error))
}
export const runtimeVoice = new NativeRuntimeVoice(runtimeWorkbench, {
  timers: runtimeTimers,
  playbackTiming: timing => phoneTraces.outputTiming({...timing, runId: timing.runId ?? undefined}),
  firstSegmentPolicy: process.env.EXPO_PUBLIC_AIOS_VOICE_SHORT_FIRST_CHUNK === "0" ? "legacy" : "short",
  continuousSpeech: process.env.EXPO_PUBLIC_AIOS_VOICE_CONTINUOUS_SPEECH !== "0",
  playbackChanged: (record) => {
    if (receiptsEnabled) outputReceipts.changed(record)
  },
  display: displayOnGlasses,
  notify: notifyOnPhone,
})
// Route notification stops playback/leases synchronously; native teardown follows its existing
// lifecycle queue. X3 cannot inherit a pending Meta/Mentra startup or its phone-mic fallback.
let previousRouteWasX3 = isX3Selected()
subscribeDeviceRoute(() => {
  if (isX3Selected() || previousRouteWasX3) void runtimeVoice.stop().catch(error => runtimeWorkbench.reportError(error))
  previousRouteWasX3 = isX3Selected()
})
x3Audio.subscribe(() => {void runtimeVoice.stop().catch(error => runtimeWorkbench.reportError(error))})
runtimeWorkbench.subscribeConnector((credentials) => {
  const scope = credentials ? JSON.stringify([connectorAccountId, credentials.baseUrl, credentials.deviceId]) : ""
  if (!scope || traceStore.getString("scope.v1") !== scope) {phoneTraces.clear(); clearNativeTrace()}
  traceStore.set("scope.v1", scope)
  receiptsEnabled = !!credentials
  outputReceipts.clear()
  if (!credentials) void runtimeVoice.stop().catch((error) => runtimeWorkbench.reportError(error))
})

/**
 * 可乐助手常驻：登录并连上 AIOS 后语音就一直开着，用户不用去开发者页打开。
 * 条件没齐（还没连上、没选到眼镜麦克风）就过 5 秒再试；
 * 开着时每 60 秒碰一下 Gateway（JS 和原生两条连接各一次），让手机到服务器的连接一直是热的，
 * 下一句回答不用重新握手。开发者页手动关掉后，这次运行里不再自动打开。
 */
let residentHeldOff = false
let micRefused = false
let lastWarm = 0
export function setVoiceResident(on: boolean) {
  residentHeldOff = !on
  if (on) micRefused = false
}
BgTimer.setInterval(() => {
  if ((isX3Selected() && !x3Audio.configured()) || isAiosPaused() || residentHeldOff || micRefused) return
  const credentials = runtimeWorkbench.getConnectorCredentials()
  if (!credentials) return
  if (!runtimeVoice.isActive()) {
    void runtimeVoice.start().catch((error: unknown) => {
      // Never ask for the microphone again and again: wait until the user turns it on.
      if (error instanceof Error && error.message.includes("麦克风权限")) micRefused = true
    })
    return
  }
  if (Date.now() - lastWarm < 60_000) return
  lastWarm = Date.now()
  void runtimeWorkbench.gateway("/v1/voice/capabilities").catch(() => undefined)
  void BluetoothSdk.keepRuntimeSpeechWarm?.(credentials.baseUrl, credentials.token).catch(() => undefined)
}, 5_000)

// Diagnostics share the existing background timer, never the audio/input critical path.
BgTimer.setInterval(() => {
  if (isAiosPaused() || !runtimeWorkbench.getConnectorCredentials()) return
  try {const raw = BluetoothSdk.getRuntimeVoiceTimings?.(); if (raw) {nativePhoneTraceSnapshot = raw;phoneTraces.native(raw)}} catch { /* Optional older native binary. */ }
  void phoneTraces.flush()
}, 2_000)
