import {x3Audio} from "./x3/audio"
import {defaultRuntimeTimers, type RuntimeTimers} from "../../../aios/packages/runtime-client/src/index"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {createMMKV} from "react-native-mmkv"
import {PermissionsAndroid, Platform} from "react-native"
import {micStateCoordinator} from "./device-resources"
import {isMetaSelected} from "./meta-services"
import {isX3Selected} from "./device-route"
import type {UtteranceLock} from "./runtime-focus"
import type {AddressingResult, RuntimeWorkbenchController, WakeKind} from "./runtime-workbench"
import {isInterruptPhrase, isWakeOnly, LEGACY_FOLLOWUP_MS, NAMES_REFRESH_MS, ROUTED_FOLLOWUP_MS, WAKE_CARRY_MS, wakeKeywords} from "./runtime-addressing"
import type {FormalOutput} from "../../../aios/packages/runtime-client/src/index"
import {RuntimeVoicePlayback, type FirstSpeechSegmentPolicy, type PlaybackRecord, type VoicePlaybackTiming} from "./runtime-voice"
import {ECHO_PARTIAL_DECIDE_CHARS, EchoTracker, normalizeEchoText} from "./echo-filter"
import {selfGateBypassed} from "./data/dev-flags"
import {ownVoiceOf} from "./self-gate"
import {voiceDiagnosticOf, type VoiceDecisionReason} from "./voice-diagnostics"
export {OWN_VOICE_DBFS, ownVoiceOf, pSelfOf} from "./self-gate"

export const RUNTIME_VOICE_MIC_OWNER = "aios.runtime.voice"
/**
 * pending: the old chain runs on the focus while the Hub is asked; kept / moved: the chosen
 * conversation holds the lock; deferred: unwoken and nobody addressed yet, judged again on the
 * whole sentence; hub: a code Experience only the Hub can reach.
 */
type Routing = {wake: WakeKind; wakeName: string | null; startedAtMs: number; native: {utteranceId: string; timestamp: number}
  version: number; state: "pending" | "kept" | "moved" | "deferred" | "hub"; cue: string | null
  selection?: Promise<void>; failure?: unknown; finalizing?: boolean; wakeOnly?: boolean
  /** Own-voice probability from loudness (design 对话路由 11.7); null when not measured. */
  pSelf: number | null
  /** Who the Hub chose (its owner slug), for the listening event's addressed_to. */
  owner: string | null}
/** While an Experience that sees is running, unwoken speech keeps reaching it for up to two minutes (5.2). */
export const SEEING_FOLLOWUP_MS = 120_000
/** Ambient noise can finalize as empty or punctuation-only text; such finals never become a turn. */
const spokenText = (text?: string) => {const trimmed = text?.trim() ?? ""; return /[\p{L}\p{N}]/u.test(trimmed) ? trimmed : ""}
type NativeVoiceEvent = {audioTargetAddress?: string; audioGeneration?: number; type: string; generation: number; timestamp: number; utteranceId?: string; wake?: boolean; text?: string; error?: string; reason?: string;
  keyword?: string; wakeKind?: string; wakeName?: string; startedAtMs?: number;
  revision?: number; audioTimeMs?: number; speaking?: boolean; caughtUp?: boolean; silenceMs?: number;
  sourceRevision?: number; sourceAudioTimeMs?: number; sourceText?: string; remainingLeaseMs?: number; ageMs?: number; hypothesisId?: string
  /** RMS of the voiced samples so far (utterance_start / final), dBFS. */
  speechDbfs?: number}

/** Host voice owns a normal microphone lease, while native KWS taps the shared verified PCM. */
/** Background retries for voice capabilities a slow or unreachable Gateway left unknown at start. */
const CAPABILITY_RETRY_MS = [3_000, 10_000, 30_000, 60_000]

export class NativeRuntimeVoice {
  private desired = false
  private active = false
  private paused = false
  private epoch = 0
  private nativeGeneration: number | null = null
  private lifecycle = Promise.resolve()
  private subscriptions: Array<() => void> = []
  private utterances = new Map<string, Promise<UtteranceLock>>()
  /** Locks that have resolved, so routing can look at one without waiting for it. */
  private resolvedLocks = new WeakMap<Promise<UtteranceLock>, UtteranceLock>()
  private currentUtterance: string | null = null
  private x3UtteranceInput: {id: string; token: string} | null = null
  /**
   * Hub route selection per utterance (对话路由 §10). It only picks the conversation; the
   * utterance itself always runs the phone's own chain (lock, preparation, submission).
   */
  private routing = new Map<string, Routing>()
  private wakeNameOwners = new Map<string, string>()
  private addressingVersion: string | null = null
  private playback?: RuntimeVoicePlayback
  private configureCloudAsr?: () => void
  private streamingSpeech = false
  private shadowHypothesesEnabled = false
  private preparationObservationsEnabled = false
  private capabilityRetry: unknown
  private seeing = false
  /** 「你好可乐」 said on its own: the next sentence (within WAKE_CARRY_MS) carries that wake. */
  private carriedWake: {wake: WakeKind; wakeName: string | null; until: number} | null = null
  private namesAbort?: AbortController
  private capabilityAbort?: AbortController
  private readonly store = createMMKV({id: "aios.glass.voice-playback"})
  /** What the assistant just said, to drop the microphone's echo of it (echo-filter.ts). */
  private readonly echo = new EchoTracker()
  /**
   * Utterances that began while the assistant spoke or just after (echo window). `bargeIn`: the
   * phone-side interrupt is still waiting for enough text to tell the user from the echo.
   */
  private echoWindow = new Map<string, {bargeIn: boolean}>()
  constructor(private readonly controller: RuntimeWorkbenchController, private readonly options: {
    timers?: RuntimeTimers
    microphone?: (enabled: boolean) => void
    playbackChanged?: (record: PlaybackRecord) => void
    /** Read-only observer of exact output playback stages; never awaited. */
    playbackTiming?: (timing: VoicePlaybackTiming) => void
    /** Where a display_only output (interrupt gate verdict) is shown instead of spoken. Absent: shown nowhere on glasses. */
    display?: (text: string) => void
    /** Where an output the user chose to receive on the phone goes (glasses without a display). */
    notify?: (output: FormalOutput) => void
    /** Experimental second ASR stream; disabled until explicitly requested. */
    shadowHypotheses?: boolean
    /** Explicit rollback for first-sentence segmentation; never changes model output. */
    firstSegmentPolicy?: FirstSpeechSegmentPolicy
    /** Queue each server-synthesized segment into one output AudioTrack. */
    continuousSpeech?: boolean
  } = {}) {}

  private get timers(): RuntimeTimers {return this.options.timers ?? defaultRuntimeTimers}
  private microphone(enabled: boolean) {
    // Strict X3 audio requires its explicit associated target; cleanup always remains available.
    if (enabled && (isX3Selected() && !x3Audio.configured())) return
    if (this.options.microphone) this.options.microphone(enabled)
    else micStateCoordinator.setOwnerRequirements(RUNTIME_VOICE_MIC_OWNER, {pcm: enabled, lc3: false})
  }
  private suspended = false
  setSuspended(value: boolean): Promise<void> {
    this.suspended = value
    return value ? this.stop() : Promise.resolve()
  }
  isActive() {return this.active}
  snapshot() {return {active: this.active, paused: this.paused, native: BluetoothSdk.getRuntimeVoice(), playback: this.playback?.snapshot() ?? []}}
  start(): Promise<void> {
    if ((isX3Selected() && !x3Audio.configured())) return Promise.reject(new Error("X3 音频尚未接通，未启用旧眼镜或手机麦克风。"))
    if (this.suspended) return Promise.reject(new Error("AIOS 已暂停，请先恢复 AIOS。"))
    this.desired = true
    this.lifecycle = this.lifecycle.catch(() => undefined).then(() => this.begin())
    return this.lifecycle
  }
  private async begin() {
    // Route checks add no I/O. Permission/model waits retain the startup epoch so a device
    // change cannot enable capture after those existing asynchronous operations finish.
    if ((isX3Selected() && !x3Audio.configured())) throw new Error("X3 音频尚未接通，未启用旧眼镜或手机麦克风。")
    if (this.active || !this.desired || this.suspended) return
    const startingEpoch = this.epoch
    if (Platform.OS !== "android") throw new Error("当前本地唤醒语音仅支持 Android。")
    if (!this.controller.getConnectorCredentials()) throw new Error("请先连接 AIOS。")
    if (!(await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO))) {
      if ((isX3Selected() && !x3Audio.configured()) || startingEpoch !== this.epoch || !this.desired || this.suspended) return
      const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
      if (result !== PermissionsAndroid.RESULTS.GRANTED) throw new Error("需要麦克风权限才能接收眼镜语音。")
    }
    if ((isX3Selected() && !x3Audio.configured()) || startingEpoch !== this.epoch || !this.desired || this.suspended) return
    // A retained visual policy is not an active X3 camera stream: X3 look owns a
    // bounded one-shot request and does not mutate the HFP lease. Its continuous
    // camera path still checks actual AV capability independently. Do not block
    // voice on a subscription that cannot currently capture; add no startup wait.
    // Preserve the existing Meta path and other-device exclusion.
    if (!isMetaSelected() && !isX3Selected() &&
        Object.values(this.controller.getSnapshot().activities).some(activity => activity && ["active", "starting"].includes(activity.status) && activity.policy.visual?.source_enabled))
      throw new Error("当前设备无法同时使用相机与麦克风，请先停止视觉 Experience。")
    const route = BluetoothSdk.getSelectedBluetoothAudio()
    if (route.enabled !== true || typeof route.targetName !== "string" || !route.targetName) throw new Error("请先连接并选择眼镜麦克风。")
    const epoch = ++this.epoch
    this.active = true; this.paused = false; this.nativeGeneration = null; this.streamingSpeech = false; this.shadowHypothesesEnabled = false
    this.preparationObservationsEnabled = false
    // Negotiate once while the input models load, never before every sentence.
    // Runtime speech is synthesized on the server. A failed/unconfigured
    // service must not silently switch to a phone TTS model.
    let endpointEnabled = false
    let anticipationEnabled = false
    let cloudAsrEnabled = false
    let cloudAsrKnown = typeof BluetoothSdk.configureRuntimeCloudAsr !== "function"
    let cloudCredentialsVersion = 0
    this.configureCloudAsr = () => {
      const credentials = this.controller.getConnectorCredentials()
      const enabled = this.active && !this.paused && cloudAsrEnabled && !!credentials
      BluetoothSdk.configureRuntimeCloudAsr?.(enabled ? credentials!.baseUrl : null, enabled ? credentials!.token : null, enabled)
    }
    this.configureCloudAsr()
    let speechKnown = false, endpointKnown = false, preparationKnown = false
    const configureEndpoint = () => {
      const credentials = this.controller.getConnectorCredentials()
      BluetoothSdk.configureRuntimeEndpoint(credentials?.baseUrl ?? null, credentials?.token ?? null, endpointEnabled && !!credentials)
    }
    const configureAnticipation = () => {
      const credentials = this.controller.getConnectorCredentials()
      BluetoothSdk.configureRuntimeAnticipation?.(credentials?.baseUrl ?? null, credentials?.token ?? null,
        anticipationEnabled && !!credentials)
      BluetoothSdk.configureRuntimeShadowHypotheses?.(this.shadowHypothesesEnabled && !!credentials)
      BluetoothSdk.configureRuntimePreparationObservations?.(this.preparationObservationsEnabled && !!credentials)
    }
    /**
     * One round of capability negotiation. A probe that times out or cannot reach the Gateway
     * leaves its feature unknown (not "off"), so a slow network at start never disables
     * preparation, streaming speech or the endpoint for the whole run (see retry below).
     */
    const negotiate = (timeoutMs: number) => {
      let capabilityTimer: unknown
      const capabilityAbort = new AbortController()
      this.capabilityAbort = capabilityAbort
      const capabilityDeadline = new Promise<null>(resolve => {
        capabilityTimer = this.timers.setTimeout(() => {capabilityAbort.abort(); resolve(null)}, timeoutMs)
      })
      const probe = (path: string) => Promise.race([
        this.controller.gateway<unknown>(path, undefined, "GET", capabilityAbort.signal).catch(() => null), capabilityDeadline,
      ])
      const live = () => !(isX3Selected() && !x3Audio.configured()) && this.active && epoch === this.epoch
      const speech = speechKnown ? Promise.resolve() : probe("/v1/voice/capabilities").then(value => {
        if (!live() || value === null) return
        speechKnown = true
        const capabilities = value as {streaming?: unknown; format?: unknown; sampleRate?: unknown; channels?: unknown}
        this.streamingSpeech = typeof BluetoothSdk.speakRuntimeStreamingSentence === "function" &&
          capabilities?.streaming === true && capabilities.format === "pcm_s16le" &&
          capabilities.sampleRate === 24000 && capabilities.channels === 1
      })
      // Optional endpoint negotiation never holds up server TTS or microphone startup.
      const endpoint = endpointKnown ? Promise.resolve() : probe("/v1/voice/endpoint/capabilities").then(value => {
        if (!live() || value === null) return
        endpointKnown = true
        endpointEnabled = (value as {enabled?: unknown})?.enabled === true
        if (this.nativeGeneration !== null) configureEndpoint()
      }).catch(() => undefined)
      const credentialsVersion = cloudCredentialsVersion
      const cloudAsr = cloudAsrKnown ? Promise.resolve() : probe("/v1/voice/asr/capabilities").then(value => {
        if (!live() || value === null || credentialsVersion !== cloudCredentialsVersion) return
        cloudAsrKnown = true
        const capability = value as {enabled?: unknown; provider?: unknown; waitMs?: unknown}
        cloudAsrEnabled = typeof BluetoothSdk.configureRuntimeCloudAsr === "function" &&
          capability?.enabled === true && capability.provider === "bailian" && capability.waitMs === 200
        if (this.nativeGeneration !== null) this.configureCloudAsr?.()
      }).catch(() => undefined)
      const preparation = preparationKnown ? Promise.resolve() : probe("/v1/voice/anticipation/capabilities").then(async value => {
        if (!live() || value === null) return
        const capability = value as {enabled?: unknown; protocolVersion?: unknown}
        const enabled = typeof BluetoothSdk.configureRuntimeAnticipation === "function" &&
          capability?.enabled === true && capability.protocolVersion === 1
        const shadowRequested = this.options.shadowHypotheses === true && typeof BluetoothSdk.configureRuntimeShadowHypotheses === "function"
        // The owner-aware Runtime capability decides Chat preparation; the optional
        // Gateway predictor only adds hints. An old native bridge without partial
        // observations simply never prepares.
        const observations = typeof BluetoothSdk.configureRuntimePreparationObservations === "function"
        const requested = enabled || shadowRequested || observations
        const ready = await this.controller.configureVoicePreparation(requested, shadowRequested ? {shadowHypotheses: true} : {})
        if (!live()) return
        // Not ready although requested: the Runtime capability could not be loaded; try again later.
        preparationKnown = ready || !requested
        this.preparationObservationsEnabled = ready && observations
        anticipationEnabled = ready && enabled
        this.shadowHypothesesEnabled = ready && shadowRequested
        if (this.nativeGeneration !== null) configureAnticipation()
      }).catch(() => undefined)
      const round = Promise.all([speech, endpoint, preparation, cloudAsr]).finally(() => {
        this.timers.clearTimeout(capabilityTimer); if (this.capabilityAbort === capabilityAbort) this.capabilityAbort = undefined
      })
      return {speech, round}
    }
    // Negotiate once while the input models load, never before every sentence.
    // Runtime speech is synthesized on the server. A failed/unconfigured
    // service must not silently switch to a phone TTS model.
    const first = negotiate(1500)
    const speechCapabilities = first.speech
    // Whatever stayed unknown (slow or unreachable Gateway) is asked again in the background.
    const retry = (attempt: number) => {
      if (!this.active || epoch !== this.epoch || (speechKnown && endpointKnown && preparationKnown && cloudAsrKnown)) return
      this.timers.clearTimeout(this.capabilityRetry)
      const delay = CAPABILITY_RETRY_MS[Math.min(attempt, CAPABILITY_RETRY_MS.length - 1)]
      this.capabilityRetry = this.timers.setTimeout(() => {
        if (!this.active || epoch !== this.epoch) return
        void negotiate(5000).round.finally(() => retry(attempt + 1))
      }, delay)
    }
    this.subscriptions.push(this.controller.subscribeConnector(() => {
      cloudCredentialsVersion++
      cloudAsrEnabled = false
      cloudAsrKnown = typeof BluetoothSdk.configureRuntimeCloudAsr !== "function"
      this.configureCloudAsr?.()
      this.timers.clearTimeout(this.capabilityRetry)
      retry(0)
    }))
    void first.round.finally(() => retry(0))
    this.echo.reset(); this.echoWindow.clear()
    const echo = this.echo
    this.playback = new RuntimeVoicePlayback({
      firstSegmentPolicy: this.options.firstSegmentPolicy,
      store: {
        load: () => {try {return JSON.parse(this.store.getString("outputs.v1") ?? "[]")} catch {return []}},
        save: records => this.store.set("outputs.v1", JSON.stringify(records)),
      },
      player: {
        prepare: token => {
          if ((isX3Selected() && !x3Audio.verified())) throw new Error("X3_AUDIO_UNAVAILABLE")
          return BluetoothSdk.prepareRuntimeSpeech(token)
        },
        trace: value => {
          const sdk = BluetoothSdk as typeof BluetoothSdk & {setRuntimeSpeechTrace?:
            (token: string, outputId: string, runId: string, sessionId: string, isAck: boolean) => boolean}
          sdk.setRuntimeSpeechTrace?.(value.token, value.outputId, value.runId ?? "", value.sessionId, value.isAck)
        },
        speak: async (text, token) => {
          await speechCapabilities
          if ((isX3Selected() && !x3Audio.verified()) || !this.active || this.paused || epoch !== this.epoch) return {state: "cancelled"}
          if (!this.streamingSpeech) throw new Error("服务器语音服务未就绪，请检查 Glass Gateway 的 TTS 配置。")
          const credentials = this.controller.getConnectorCredentials()
          if (!credentials) return Promise.resolve({state: "cancelled"})
          echo.spoke(text)
          try {return await BluetoothSdk.speakRuntimeStreamingSentence(text, token, credentials.baseUrl, credentials.token)}
          finally {echo.ended()}
        },
        cancel: () => {echo.ended(); BluetoothSdk.cancelRuntimeSpeech()},
        ...(typeof BluetoothSdk.playRuntimeEarcon === "function" ? {
          earcon: async (kind: string, token: string) => {
            if ((isX3Selected() && !x3Audio.verified()) || !this.active || this.paused || epoch !== this.epoch) return {state: "cancelled"}
            return BluetoothSdk.playRuntimeEarcon!(kind, token)
          },
        } : {}),
        ...(this.options.continuousSpeech !== false &&
            typeof BluetoothSdk.appendRuntimeStreamingSentence === "function" &&
            typeof BluetoothSdk.finishRuntimeStreamingSpeech === "function" ? {
          stream: {
            append: async (text: string, token: string) => {
              await speechCapabilities
              if ((isX3Selected() && !x3Audio.verified()) || !this.active || this.paused || epoch !== this.epoch) return {state: "cancelled"}
              if (!this.streamingSpeech) throw new Error("服务器语音服务未就绪，请检查 Glass Gateway 的 TTS 配置。")
              const credentials = this.controller.getConnectorCredentials()
              if (!credentials) return {state: "cancelled"}
              // Queued into the playing track: counts as spoken until the track finishes.
              echo.spoke(text)
              const result = await BluetoothSdk.appendRuntimeStreamingSentence(text, token, credentials.baseUrl, credentials.token)
              if (result.state !== "queued") echo.ended()
              return result
            },
            finish: async (token: string) => {
              if ((isX3Selected() && !x3Audio.verified()) || !this.active || this.paused || epoch !== this.epoch || !this.controller.getConnectorCredentials())
                {echo.ended(); return {state: "cancelled"}}
              try {return await BluetoothSdk.finishRuntimeStreamingSpeech(token)}
              finally {echo.ended()}
            },
          },
        } : {}),
      },
      priority: output => {
        if (output.delivery_kind === "direct_response") return 3
        const activity = this.controller.getSnapshot().activities[output.session_id]
        if (activity?.activity_id !== output.activity_id) return 0
        return activity.experience_mode === "guardian" ? 1 : activity.experience_mode === "realtime" ? 2 : 0
      },
      changed: this.options.playbackChanged,
      // The interrupt gate's display_only verdict: show on the glasses (when the Host wires a display), never speak.
      display: output => this.options.display?.(output.text),
      notify: output => this.options.notify?.(output),
      announce: target => this.controller.takeAnnouncement(target),
      error: error => this.controller.setVoiceStatus(`播报失败：${error instanceof Error ? error.message : String(error)}`),
      timing: timing => {
        console.info("AIOS_D21_VOICE_TIMING", timing)
        try {this.options.playbackTiming?.(timing)} catch { /* Diagnostics must not change speech delivery. */ }
      },
    })
    const native = BluetoothSdk.addListener("runtime_voice", event => this.event(event, epoch))
    const health = BluetoothSdk.addListener("mic_health", event => {
      if (!this.active || this.paused) return
      const values = event as unknown as Record<string, unknown>
      if (values.state === "error") {
        this.playback?.interrupt(); this.abandonAll()
        this.controller.setVoiceStatus(`眼镜收音已停止：${String(values.error ?? "输入路由不可用")}`)
      } else if (values.state === "recording" && values.route === "phone_mic_fallback") {
        this.controller.setVoiceStatus("眼镜未佩戴或通话通道不稳，暂用手机麦克风，说“可乐”或“你好可乐”开始对话")
      } else if (values.state === "recording") {
        this.controller.setVoiceStatus("眼镜已就绪，说“可乐”或“你好可乐”开始对话")
      }
    })
    this.subscriptions.push(() => native.remove(), () => health.remove(), this.controller.subscribeOutputs(output => {
      if (this.active && !this.paused && (!isX3Selected() || x3Audio.verified())) this.playback?.accept(output)
    }))
    try {
      this.controller.setVoiceStatus("正在准备唤醒、识别和服务器语音…")
      await Promise.all([BluetoothSdk.prepareRuntimeInputModels(), speechCapabilities])
      if ((isX3Selected() && !x3Audio.configured()) || !this.active || epoch !== this.epoch) return
      if (!this.streamingSpeech) throw new Error("服务器语音服务未就绪，请检查 Glass Gateway 的 TTS 配置。")
      const credentials = this.controller.getConnectorCredentials()
      if (!credentials) throw new Error("请先连接 AIOS。")
      const result = await BluetoothSdk.startRuntimeVoice()
      if ((isX3Selected() && !x3Audio.configured()) || !this.active || epoch !== this.epoch) {await BluetoothSdk.stopRuntimeVoice(); return}
      this.nativeGeneration = typeof result.generation === "number" ? result.generation : null
      configureEndpoint()
      configureAnticipation()
      this.configureCloudAsr?.()
      if (this.paused) BluetoothSdk.pauseRuntimeVoice(true)
      else this.microphone(true)
      this.controller.setVoiceStatus("正在连接眼镜麦克风…")
      void this.refreshAddressing(epoch)
      let namesTimer: unknown
      const refreshNames = () => {
        if (!this.active || epoch !== this.epoch) return
        void this.refreshAddressing(epoch)
        namesTimer = this.timers.setTimeout(refreshNames, NAMES_REFRESH_MS)
      }
      namesTimer = this.timers.setTimeout(refreshNames, NAMES_REFRESH_MS)
      this.subscriptions.push(() => this.timers.clearTimeout(namesTimer))
      this.seeing = this.seeingNow()
      this.subscriptions.push(this.controller.subscribe(() => {if (this.active && epoch === this.epoch) this.refreshFloor()}))
    } catch (error) {await this.end(); throw error}
  }
  /** Names from the Hub become extra wake keywords; a Hub without routing keeps the old behaviour. */
  private async refreshAddressing(epoch: number) {
    // At most one background name refresh; it must not accumulate behind a weak network.
    if (this.namesAbort || !this.active || epoch !== this.epoch) return
    const abort = new AbortController()
    this.namesAbort = abort
    const timer = this.timers.setTimeout(() => abort.abort(), 8_000)
    try {
      const names = await this.controller.loadAddressingNames(abort.signal)
      if (abort.signal.aborted) return
      if (!this.active || epoch !== this.epoch) return
      if (!names) {this.dropNamesIfUnsupported(); return}
      if (names.version && names.version === this.addressingVersion) return
      const keywords = wakeKeywords(names)
      const result = await BluetoothSdk.configureRuntimeAddressing?.([...keywords.keys()], this.followupMs())
      if (!this.active || epoch !== this.epoch) return
      this.wakeNameOwners = keywords
      this.addressingVersion = names.version || null
      if (result && Object.keys(result.rejected).length) console.info("AIOS_ADDRESSING_NAMES_REJECTED", result.rejected)
    } catch {
      // 404 is recorded by the controller (old path); other failures retry on the next refresh.
      if (this.active && epoch === this.epoch) this.dropNamesIfUnsupported()
    } finally {
      this.timers.clearTimeout(timer)
      if (this.namesAbort === abort) this.namesAbort = undefined
    }
  }
  /**
   * Loudness only tells the wearer apart on the glasses' call microphone (at the mouth). On the phone's
   * own microphone (fallback) the wearer is quiet too: unknown, never "not the wearer".
   */
  private ownVoice(dbfs: unknown): number | null {
    return ownVoiceOf(BluetoothSdk.getSelectedBluetoothAudio()?.route, dbfs, selfGateBypassed())
  }
  private recordVoiceDiagnostic(event: NativeVoiceEvent, pSelf: number | null, decisionReason: VoiceDecisionReason,
    wakeDetected?: boolean | null) {
    try {
      const diagnostic = voiceDiagnosticOf(event, {route: BluetoothSdk.getSelectedBluetoothAudio()?.route,
        bypass: selfGateBypassed(), pSelf, decisionReason, wakeDetected})
      if (!diagnostic) return
      try {console.info("AIOS_VOICE_DIAGNOSTIC", JSON.stringify(diagnostic))} catch { /* Logging cannot change speech. */ }
      this.controller.submitVoiceDiagnostic(diagnostic)
    } catch { /* Diagnostics never change the existing voice decision. */ }
  }
  /** A running Experience that sees holds the floor: unwoken speech reaches it for longer (5.2, 11.10). */
  private seeingNow() {
    return Object.values(this.controller.getSnapshot().activities)
      .some(activity => activity && ["active", "starting"].includes(activity.status) && activity.policy.visual?.source_enabled === true)
  }
  private followupMs() {return this.seeing ? SEEING_FOLLOWUP_MS : ROUTED_FOLLOWUP_MS}
  /** Re-arm the native follow-up window when a seeing Experience starts or ends. */
  private refreshFloor() {
    const seeing = this.seeingNow()
    if (seeing === this.seeing) return
    this.seeing = seeing
    if (this.addressingVersion === null) return
    void BluetoothSdk.configureRuntimeAddressing?.([...this.wakeNameOwners.keys()], this.followupMs())?.catch(() => undefined)
  }
  /** Native wake names outlive a voice session; a Hub without routing must not keep them. */
  private dropNamesIfUnsupported() {
    if (this.controller.addressingAvailable() === false) this.stopAddressing()
  }
  private stopAddressing() {
    this.addressingVersion = null; this.wakeNameOwners = new Map()
    void BluetoothSdk.configureRuntimeAddressing?.([], LEGACY_FOLLOWUP_MS)?.catch(() => undefined)
  }
  /** The old chain's lock for this utterance: the focused conversation (or a new chat), never waiting for routing. */
  private lockUtterance(utteranceId: string, lock: Promise<UtteranceLock>, currentInput: () => boolean) {
    this.utterances.set(utteranceId, lock)
    void lock.then(value => {this.resolvedLocks.set(lock, value)}, () => undefined)
    void lock.catch(error => {
      if (this.utterances.get(utteranceId) !== lock) return
      this.utterances.delete(utteranceId)
      if (!currentInput()) return
      BluetoothSdk.cancelRuntimeUtterance(); this.playback?.hold(false)
      this.controller.setVoiceStatus(`语音会话未就绪：${error instanceof Error ? error.message : String(error)}`)
    })
  }
  private releaseLock(utteranceId: string) {
    const pending = this.utterances.get(utteranceId)
    this.utterances.delete(utteranceId)
    void pending?.then(lock => this.controller.abandonUtterance(lock)).catch(() => undefined)
  }
  /**
   * Ask the Hub who should answer while the user is still talking. Nothing waits for it: the
   * old chain already prepares on the focus. When the answer names another conversation the
   * utterance moves there (focus, lock and preparation); the final then goes there too.
   */
  private selectRoute(utteranceId: string, routing: Routing, text: string, epoch: number, currentInput: () => boolean): Promise<void> {
    const selection = this.resolveRoute(utteranceId, routing, text, epoch, currentInput)
    routing.selection = selection
    return selection
  }
  private async resolveRoute(utteranceId: string, routing: Routing, text: string, epoch: number, currentInput: () => boolean) {
    const version = ++routing.version
    routing.failure = undefined
    const live = () => this.active && epoch === this.epoch && this.routing.get(utteranceId) === routing && routing.version === version
    let result: AddressingResult | null
    try {
      result = await this.controller.selectRoute({native: routing.native, text, wake: routing.wake, wakeName: routing.wakeName, pSelf: routing.pSelf,
        startedAtMs: routing.startedAtMs, endedAtMs: null})
    } catch (error) {if (live()) routing.failure = error; return}
    if (!live()) return
    // A pure wake has no input to deliver. Once the next utterance starts it carries its own
    // wake/selection, so this late acknowledgement must not move that newer conversation's focus.
    if (routing.wakeOnly && !currentInput()) {this.releaseLock(utteranceId); return}
    if (result === null) {this.stopAddressing(); return}
    const {route} = result
    routing.owner = route.owner ?? null
    if (route.kind === "none" || route.rule === 7) {
      // Woken: the old default (focus or a new chat). Unwoken: nobody is addressed; the whole sentence decides.
      if (routing.wake !== null) {routing.state = "kept"; return}
      routing.state = "deferred"; this.releaseLock(utteranceId); return
    }
    if (!route.session_id) {routing.state = "hub"; this.releaseLock(utteranceId); return}
    routing.cue = result.announce?.earcon ?? null
    const pending = this.utterances.get(utteranceId)
    // An unresolved focus lock can still be waiting for an unrelated chat creation. The route's
    // explicit target is already known, so do not wait for that old lock to discover its target.
    const held = pending ? this.resolvedLocks.get(pending) ?? null : null
    if (held && held.sessionId === route.session_id && (!route.activity_id || held.activityId === route.activity_id)) {
      routing.state = "kept"
      void this.controller.adoptRoute(result, routing.native).catch(() => undefined)
      return
    }
    routing.state = "moved"
    if (held) this.controller.abandonUtterance(held)
    else if (pending) void pending.then(lock => this.controller.abandonUtterance(lock)).catch(() => undefined)
    this.lockUtterance(utteranceId, this.controller.adoptRoute(result, routing.native).then(() => {
      if (!live()) throw new Error("这次语音输入已取消。")
      return this.controller.startUtterance({wake: routing.wake !== null, native: routing.native,
        target: {sessionId: route.session_id!, activityId: route.activity_id ?? null}})
    }), currentInput)
  }
  /** An utterance nobody was addressed by at its start: the Hub judges the whole sentence (10–60 s window). */
  private async routeWhole(event: NativeVoiceEvent, routing: Routing, epoch: number, currentInput: () => boolean) {
    const text = spokenText(event.text)
    const live = () => this.active && epoch === this.epoch && !this.paused && this.routing.get(event.utteranceId!) === routing
    if (!text || !live()) return
    const status = (value: string) => {if (currentInput()) this.controller.setVoiceStatus(value)}
    try {
      if (routing.state === "hub") {
        // A code Experience has no conversation on the phone; only the Hub can hand it the sentence.
        const result = await this.controller.routeUtterance({text, wake: routing.wake, wakeName: routing.wakeName, pSelf: routing.pSelf,
          startedAtMs: routing.startedAtMs, endedAtMs: event.timestamp})
        if (result) status(`已交给${result.route.name ?? "处理方"}，可以继续说话`)
        return
      }
      const result = await this.controller.selectRoute({native: routing.native, text, wake: routing.wake, wakeName: routing.wakeName, pSelf: routing.pSelf,
        startedAtMs: routing.startedAtMs, endedAtMs: event.timestamp})
      if (!live()) return
      let target: Pick<UtteranceLock, "sessionId" | "activityId"> | undefined
      if (result === null) this.stopAddressing()
      else if (result.route.kind === "none" || result.route.rule === 7) {status("已听到，没有交给任何处理方"); return}
      else if (!result.route.session_id) {
        routing.state = "hub"; await this.routeWhole(event, routing, epoch, currentInput); return
      } else {
        target = {sessionId: result.route.session_id, activityId: result.route.activity_id ?? null}
        await this.controller.adoptRoute(result, routing.native)
        if (!live()) return
        if (result.announce?.earcon) this.playback?.cue(result.announce.earcon)
      }
      const lock = await this.controller.startUtterance({wake: routing.wake !== null, native: routing.native, target})
      if (!live()) {this.controller.abandonUtterance(lock); return}
      status("正在提交语音…")
      await this.controller.submitUtterance(lock, text)
      status("已发送，可以继续说话")
    } catch (error) {
      status(`语音提交失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /** Finish against this utterance's chosen route, even when selection completes after ASR. */
  private async finishFinal(event: NativeVoiceEvent, routing: Routing | undefined, epoch: number, currentInput: () => boolean) {
    const id = event.utteranceId!
    const live = () => this.active && !this.paused && epoch === this.epoch &&
      (!routing || this.routing.get(id) === routing)
    try {
      if (routing) {
        // A wake detected after VAD may replace an earlier selection. Await the latest request,
        // using its existing deadline; no extra request or timeout is introduced here.
        let selection: Promise<void> | undefined
        do {
          selection = routing.selection
          await selection
          if (!live()) return
        } while (selection !== routing.selection)
        if (routing.failure !== undefined) throw routing.failure
        if (routing.state === "deferred" || routing.state === "hub") {
          this.releaseLock(id)
          await this.routeWhole(event, routing, epoch, currentInput)
          return
        }
      }
      const pending = this.utterances.get(id)
      if (!pending) return
      if (!routing) this.utterances.delete(id)
      const lock = await pending
      if (!live() || !spokenText(event.text) || (routing && routing.wake !== null && isWakeOnly(event.text ?? ""))) {
        this.controller.abandonUtterance(lock)
        return
      }
      this.utterances.delete(id)
      const text = spokenText(event.text)
      this.controller.submitTranscript({text, startedAtMs: routing?.startedAtMs ?? null,
        endedAtMs: Date.now(), pSelf: routing?.pSelf ?? this.ownVoice(event.speechDbfs), addressedTo: routing?.owner ?? null})
      if (routing?.cue) this.playback?.cue(routing.cue)
      console.info("AIOS_VOICE_TARGET", {utteranceId: id, sessionId: lock.sessionId, activityId: lock.activityId,
        routeVersion: routing?.version ?? null})
      if (currentInput()) this.controller.setVoiceStatus("正在提交语音…")
      await this.controller.submitUtterance(lock, text)
      if (currentInput()) this.controller.setVoiceStatus("已发送，可以继续说话")
    } catch (error) {
      if (live() && currentInput()) this.controller.setVoiceStatus(`语音提交失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (!routing || this.routing.get(id) === routing) {
        this.routing.delete(id)
        this.releaseLock(id)
      }
    }
  }
  /** Wake fields of utterance_start / utterance_wake; a name keyword maps to its canonical wake_name. */
  private wakeOf(event: NativeVoiceEvent): {wake: WakeKind; keyword: string; wakeName: string | null} {
    const wake: WakeKind = event.wake !== true ? null : event.wakeKind === "name" ? "name" : "kola"
    const keyword = event.wakeName || event.keyword || ""
    return {wake, keyword, wakeName: wake === "name" ? this.wakeNameOwners.get(keyword) ?? keyword : null}
  }
  /** Observe the same ASR text; never wait for preparation before routing/submission. */
  private prepareVisualInput(event: NativeVoiceEvent, currentInput: () => boolean) {
    if (this.controller.addressingAvailable() !== true || !event.utteranceId ||
        typeof event.text !== "string" || !spokenText(event.text)) return
    const eligible = () => {
      if (this.controller.addressingAvailable() !== true) return false
      const routing = this.routing.get(event.utteranceId!)
      // Recheck after the asynchronous session lock too: ownership or voice confidence may change.
      if (!routing || ((routing.pSelf !== null && routing.pSelf < 0.5) ||
          ["deferred", "hub"].includes(routing.state) ||
          (routing.state === "pending" && routing.wake !== "kola") ||
          (routing.owner !== null && routing.owner !== "kola"))) return false
      const queueAgeMs = Date.now() - event.timestamp
      if (!Number.isFinite(queueAgeMs) || queueAgeMs < 0 || queueAgeMs > 200) return false
      if (event.type !== "partial" && (event.caughtUp !== true || !Number.isSafeInteger(event.revision) ||
          (event.revision ?? -1) < 0 || !Number.isSafeInteger(event.audioTimeMs) || (event.audioTimeMs ?? -1) < 0)) return false
      return !this.echo.judge(event.text!, this.echoWindow.has(event.utteranceId!)).echo
    }
    if (!eligible()) return
    const pending = this.utterances.get(event.utteranceId)
    if (!pending) return
    void pending.then(lock => {
      if (currentInput() && this.utterances.get(event.utteranceId!) === pending && eligible())
        this.controller.observeVisualInput(lock, event.text!)
    }).catch(() => undefined)
  }
  private event(event: NativeVoiceEvent, epoch: number) {
    if (!this.active || this.paused || epoch !== this.epoch || (this.nativeGeneration !== null && event.generation !== this.nativeGeneration)) return
    const x3 = isX3Selected()
    const inputEvent = ["utterance_start", "utterance_wake", "partial", "asr_hypothesis", "preparation_observation", "anticipation", "final"].includes(event.type)
    const audioToken = x3 ? x3Audio.inputToken(inputEvent ? event : undefined) : null
    if (x3 && inputEvent) {
      if (!audioToken || !event.utteranceId) return
      if (event.type === "utterance_start") this.x3UtteranceInput = {id: event.utteranceId, token: audioToken}
      else if (this.x3UtteranceInput?.id !== event.utteranceId || this.x3UtteranceInput.token !== audioToken) return
    }
    const currentInput = () => this.active && !this.paused && epoch === this.epoch &&
      (!x3 || (isX3Selected() && audioToken !== null && x3Audio.inputToken() === audioToken)) &&
      (this.nativeGeneration === null || event.generation === this.nativeGeneration) && this.currentUtterance === event.utteranceId
    if (event.type === "utterance_start" && event.utteranceId) {
      const utteranceId = event.utteranceId
      this.currentUtterance = utteranceId
      const pSelf = this.ownVoice(event.speechDbfs)
      this.recordVoiceDiagnostic(event, pSelf, "native_start")
      // Only the wearer's own voice cuts the answer short; a bystander's speech never does (11.7).
      // While the assistant speaks (or just did) the start may be its own echo: the cut waits for text.
      const bargeIn = pSelf === null || pSelf >= 0.5
      if (this.echo.inWindow()) this.echoWindow.set(utteranceId, {bargeIn})
      else if (bargeIn) {this.playback?.interrupt(); this.playback?.hold(true)}
      const native = {utteranceId, timestamp: event.timestamp}
      const carried = this.carriedWake && this.carriedWake.until >= Date.now() && event.wake !== true ? this.carriedWake : null
      this.carriedWake = null
      this.lockUtterance(utteranceId, this.controller.startUtterance({wake: event.wake === true || carried !== null, native}), currentInput)
      const own = this.wakeOf(event)
      const {wake, wakeName} = carried ? {wake: carried.wake, wakeName: carried.wakeName} : own
      const keyword = own.keyword
      if (this.controller.addressingAvailable() === true) {
        const routing: Routing = {wake, wakeName, native, version: 0, state: "pending", cue: null, pSelf, owner: null,
          startedAtMs: typeof event.startedAtMs === "number" ? event.startedAtMs : event.timestamp}
        this.routing.set(utteranceId, routing)
        void this.selectRoute(utteranceId, routing, keyword, epoch, currentInput)
      }
      this.controller.setVoiceStatus(wake === "name" ? `听到「${keyword}」，正在听…` : event.wake ? "已唤醒，正在听…" : "正在听下一句话…")
    } else if (event.type === "utterance_wake" && event.utteranceId) {
      // KWS heard the wake word after VAD had already opened this utterance: ask the Hub again with it.
      // A legacy (non-routed) turn already holds its session lock.
      const routing = this.routing.get(event.utteranceId)
      const {wake, keyword, wakeName} = this.wakeOf(event)
      this.recordVoiceDiagnostic(event, this.ownVoice(event.speechDbfs), "native_wake")
      if (wake !== null) this.settleBargeIn(event.utteranceId, currentInput)
      if (!routing || wake === null || routing.wake !== null) return
      routing.wake = wake; routing.wakeName = wakeName
      if (routing.state === "deferred" || routing.state === "hub") {
        routing.state = "pending"
        this.lockUtterance(event.utteranceId, this.controller.startUtterance({wake: true, native: routing.native}), currentInput)
      }
      void this.selectRoute(event.utteranceId, routing, keyword, epoch, currentInput)
      if (currentInput()) this.controller.setVoiceStatus(wake === "name" ? `听到「${keyword}」，正在听…` : "已唤醒，正在听…")
    } else if (event.type === "partial" && event.utteranceId) {
      // A deferred barge-in (echo window) is decided once the partial is long enough to compare.
      const window = this.echoWindow.get(event.utteranceId)
      if (window?.bargeIn && typeof event.text === "string" && normalizeEchoText(event.text).length >= ECHO_PARTIAL_DECIDE_CHARS &&
          !this.echo.judge(event.text, true).echo) this.settleBargeIn(event.utteranceId, currentInput)
      this.prepareVisualInput(event, currentInput)
    } else if (event.type === "asr_hypothesis" && event.utteranceId) {
      const pending = this.utterances.get(event.utteranceId)
      if (!this.shadowHypothesesEnabled || !pending) return
      void pending.then(lock => {
        const queueAgeMs = Date.now() - event.timestamp
        if (!this.shadowHypothesesEnabled || !currentInput() || this.utterances.get(event.utteranceId!) !== pending ||
            !Number.isFinite(queueAgeMs) || queueAgeMs < 0 || queueAgeMs > 200 ||
            event.caughtUp !== true || event.speaking !== false || typeof event.silenceMs !== "number" ||
            !Number.isSafeInteger(event.silenceMs) || event.silenceMs < 200 ||
            typeof event.hypothesisId !== "string" || !event.hypothesisId || event.hypothesisId.length > 128 ||
            typeof event.sourceRevision !== "number" || !Number.isSafeInteger(event.sourceRevision) || event.sourceRevision < 0 ||
            typeof event.sourceAudioTimeMs !== "number" || !Number.isSafeInteger(event.sourceAudioTimeMs) || event.sourceAudioTimeMs < 0 ||
            typeof event.sourceText !== "string" || !event.sourceText.trim() || event.sourceText.length > 16_000 ||
            typeof event.text !== "string" || !event.text.trim() || event.text.length > 16_000 ||
            typeof event.ageMs !== "number" || !Number.isFinite(event.ageMs) || event.ageMs < 0 || event.ageMs + queueAgeMs > 200) return
        // Separate hypothesis admission: never replace the real ASR observation.
        this.controller.offerVoiceHypothesis(lock, {hypothesisId: event.hypothesisId,
          sourceRevision: event.sourceRevision, sourceText: event.sourceText,
          sourceAudioTimeMs: event.sourceAudioTimeMs, sourceAgeMs: event.ageMs + queueAgeMs, text: event.text})
      }).catch(() => undefined)
    } else if ((event.type === "preparation_observation" || event.type === "anticipation") && event.utteranceId) {
      this.prepareVisualInput(event, currentInput)
      const pending = this.utterances.get(event.utteranceId)
      if (!pending) return
      void pending.then(lock => {
        // Discard queued bridge events instead of replaying old PCM progress after a slow session open.
        const queueAgeMs = Date.now() - event.timestamp
        if (!currentInput() || this.utterances.get(event.utteranceId!) !== pending ||
            !Number.isFinite(queueAgeMs) || queueAgeMs < 0 || queueAgeMs > 200 ||
            typeof event.text !== "string" || typeof event.revision !== "number" || !Number.isSafeInteger(event.revision) || event.revision < 0 ||
            typeof event.audioTimeMs !== "number" || !Number.isSafeInteger(event.audioTimeMs) || event.audioTimeMs < 0 ||
            typeof event.speaking !== "boolean" || typeof event.caughtUp !== "boolean") return
        const sourceAgeMs = typeof event.ageMs === "number" && Number.isFinite(event.ageMs) && event.ageMs >= 0
          ? event.ageMs + queueAgeMs : undefined
        const silenceMs = typeof event.silenceMs === "number" && Number.isSafeInteger(event.silenceMs) &&
          event.silenceMs >= 0 && event.silenceMs <= event.audioTimeMs ? event.silenceMs : undefined
        const accepted = this.controller.observeVoiceInput(lock, {text: event.text, revision: event.revision,
          audioTimeMs: event.audioTimeMs, speaking: event.speaking, caughtUp: event.caughtUp,
          ...(sourceAgeMs === undefined ? {} : {sourceAgeMs}), ...(silenceMs === undefined ? {} : {silenceMs})})
        if (!accepted || event.type !== "anticipation" || !event.caughtUp || typeof event.sourceText !== "string" ||
            typeof event.sourceRevision !== "number" || !Number.isSafeInteger(event.sourceRevision) ||
            event.sourceRevision < 0 || event.sourceRevision > event.revision ||
            typeof event.sourceAudioTimeMs !== "number" || !Number.isSafeInteger(event.sourceAudioTimeMs) ||
            event.sourceAudioTimeMs < 0 || event.sourceAudioTimeMs > event.audioTimeMs ||
            typeof event.remainingLeaseMs !== "number" || !Number.isFinite(event.remainingLeaseMs) ||
            event.remainingLeaseMs <= queueAgeMs || event.remainingLeaseMs > 1500 || typeof event.ageMs !== "number" ||
            !Number.isFinite(event.ageMs) || event.ageMs < 0 || event.ageMs + queueAgeMs > 200) return
        // A timing hint may predate an ASR correction. Forward its original
        // revision/audio cut separately from the current observation above.
        this.controller.anticipateVoiceInput(lock, {sourceRevision: event.sourceRevision,
          sourceAudioTimeMs: event.sourceAudioTimeMs, remainingLeaseMs: event.remainingLeaseMs - queueAgeMs})
      }).catch(() => undefined)
    } else if (event.type === "final" && event.utteranceId) {
      this.controller.recordNativeInput("native_final", {utteranceId: event.utteranceId, timestamp: event.timestamp}, !!event.text?.trim())
      const routing = this.routing.get(event.utteranceId)
      if (routing?.finalizing) return
      if (routing) routing.finalizing = true
      const finalPSelf = this.ownVoice(event.speechDbfs)
      if (routing && finalPSelf !== null) routing.pSelf = finalPSelf
      const window = this.echoWindow.get(event.utteranceId)
      this.echoWindow.delete(event.utteranceId)
      const verdict = this.echo.judge(event.text ?? "", window !== undefined)
      const diagnosticReason: VoiceDecisionReason = verdict.echo && !isInterruptPhrase(event.text ?? "") ? "echo_dropped" :
        !spokenText(event.text) ? "empty_final" :
          routing && (routing.state === "deferred" || routing.state === "hub") ? "whole_utterance_routing" :
            !this.utterances.has(event.utteranceId) ? "no_local_lock" :
              routing && routing.wake !== null && isWakeOnly(event.text ?? "") ? "wake_only" : "final_received"
      this.recordVoiceDiagnostic(event, routing?.pSelf ?? finalPSelf, diagnosticReason, routing ? routing.wake !== null : null)
      if (verdict.echo && !isInterruptPhrase(event.text ?? "")) {
        this.routing.delete(event.utteranceId)
        // The glasses speaker heard by the glasses microphone: not routed, not sent, no barge-in.
        console.info("AIOS_ECHO_DROPPED", {utteranceId: event.utteranceId, similarity: verdict.similarity,
          chars: normalizeEchoText(event.text ?? "").length, deferredBargeIn: window?.bargeIn === true})
        const pending = this.utterances.get(event.utteranceId)
        this.utterances.delete(event.utteranceId)
        void pending?.then(lock => this.controller.abandonUtterance(lock)).catch(() => undefined)
        if (currentInput()) this.playback?.hold(false)
        return
      }
      // A real utterance whose barge-in waited for text: cut the answer now, before it is handled.
      if (window?.bargeIn && spokenText(event.text)) this.playback?.interrupt()
      if (event.text && isInterruptPhrase(event.text)) this.playback?.interrupt()
      if (currentInput()) this.playback?.hold(false)
      // 「你好可乐」 and a pause: nothing to answer yet; the next sentence is for the assistant.
      if (routing && routing.wake !== null && isWakeOnly(event.text ?? "")) {
        routing.wakeOnly = true
        this.carriedWake = {wake: routing.wake, wakeName: routing.wakeName, until: Date.now() + WAKE_CARRY_MS}
        if (currentInput()) this.controller.setVoiceStatus("在听，请说")
      }
      void this.finishFinal(event, routing, epoch, currentInput)
    } else if (event.type === "abandoned" && event.utteranceId) {
      this.recordVoiceDiagnostic(event, this.ownVoice(event.speechDbfs), "native_abandoned")
      this.controller.recordNativeInput("native_abandoned", {utteranceId: event.utteranceId, timestamp: event.timestamp}, false)
      this.routing.delete(event.utteranceId)
      this.echoWindow.delete(event.utteranceId)
      const pending = this.utterances.get(event.utteranceId)
      this.utterances.delete(event.utteranceId)
      void pending?.then(lock => this.controller.abandonUtterance(lock)).catch(() => undefined)
      if (currentInput()) this.playback?.hold(false)
    } else if (event.type === "interrupted") {
      this.playback?.interrupt()
    } else if (event.type === "route_wait") {
      this.playback?.interrupt(); this.abandonAll()
      this.controller.setVoiceStatus("等待眼镜麦克风恢复；未使用手机收音")
    } else if (event.type === "error") {
      this.playback?.interrupt(); this.abandonAll()
      this.controller.setVoiceStatus(`本地语音异常：${event.error ?? "未知错误"}`)
    }
  }
  /** A deferred barge-in turned out to be the user (different words, or a wake word): cut the answer now. */
  private settleBargeIn(utteranceId: string, currentInput: () => boolean) {
    const window = this.echoWindow.get(utteranceId)
    if (!window?.bargeIn) return
    window.bargeIn = false
    if (!currentInput()) return
    this.playback?.interrupt(); this.playback?.hold(true)
  }
  private abandonAll() {
    this.echoWindow.clear()
    this.controller.cancelVoicePreparation()
    for (const pending of this.utterances.values()) void pending.then(lock => this.controller.abandonUtterance(lock)).catch(() => undefined)
    this.utterances.clear(); this.routing.clear(); this.currentUtterance = null; this.x3UtteranceInput = null; this.playback?.hold(false)
  }
  /** The shared capture manager pauses the lease separately for look/camera arbitration. */
  pause() {
    if (!this.active || this.paused) return
    this.paused = true; this.configureCloudAsr?.(); this.playback?.interrupt(); this.abandonAll(); BluetoothSdk.pauseRuntimeVoice(true)
    this.controller.setVoiceStatus("收音已暂停，期间无法听见用户")
  }
  resume() {
    if ((isX3Selected() && !x3Audio.configured())) return
    if (this.suspended || !this.active || !this.paused) return
    this.paused = false; this.configureCloudAsr?.(); BluetoothSdk.pauseRuntimeVoice(false)
    this.controller.setVoiceStatus("正在重新核验眼镜输入路由…")
  }
  interrupt() {this.playback?.interrupt()}
  stop(): Promise<void> {
    // Stop sound and relinquish capture synchronously; model teardown follows the pending initialization.
    this.desired = false; this.active = false; this.epoch++; this.playback?.stop(); this.microphone(false)
    BluetoothSdk.configureRuntimeCloudAsr?.(null, null, false); this.configureCloudAsr = undefined
    this.shadowHypothesesEnabled = false; BluetoothSdk.configureRuntimeShadowHypotheses?.(false)
    this.preparationObservationsEnabled = false; BluetoothSdk.configureRuntimePreparationObservations?.(false)
    this.namesAbort?.abort(); this.namesAbort = undefined
    this.capabilityAbort?.abort(); this.timers.clearTimeout(this.capabilityRetry); this.capabilityRetry = undefined; BluetoothSdk.configureRuntimeEndpoint(null, null, false)
    BluetoothSdk.configureRuntimeAnticipation?.(null, null, false); void this.controller.configureVoicePreparation(false)
    this.lifecycle = this.lifecycle.catch(() => undefined).then(() => this.end())
    return this.lifecycle
  }
  private async end() {
    this.addressingVersion = null
    this.active = false; this.epoch++; this.playback?.stop(); this.playback = undefined; this.streamingSpeech = false
    BluetoothSdk.configureRuntimeCloudAsr?.(null, null, false); this.configureCloudAsr = undefined
    this.shadowHypothesesEnabled = false; BluetoothSdk.configureRuntimeShadowHypotheses?.(false)
    this.preparationObservationsEnabled = false; BluetoothSdk.configureRuntimePreparationObservations?.(false)
    this.capabilityAbort?.abort(); this.timers.clearTimeout(this.capabilityRetry); this.capabilityRetry = undefined; BluetoothSdk.configureRuntimeEndpoint(null, null, false)
    BluetoothSdk.configureRuntimeAnticipation?.(null, null, false); void this.controller.configureVoicePreparation(false)
    this.microphone(false); this.abandonAll()
    for (const remove of this.subscriptions.splice(0)) remove()
    await BluetoothSdk.stopRuntimeVoice()
    this.controller.setVoiceStatus(null)
  }
}
