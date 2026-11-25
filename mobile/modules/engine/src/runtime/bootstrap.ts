import type {CrashControllerOptions} from "../services/MentraJSCrashController"
import type {LocalAppSessionTokens} from "../services/LocalAppSessionTokens"
import type {AsyncAuthorization} from "../services/MiniappAsyncAuthorization"
import type {PermissionManifest} from "../services/MiniappPermissionPolicy"

/**
 * Bootstrap — the engine's single front door (`engine.configure` / `start` / `stop`).
 *
 * The host hands engine auth + config + analytics in one call; engine owns the
 * runtime construction behind `start()`. Internal services read this holder
 * directly instead of exposing host-facing adapter bags.
 */

export type SubjectTokenType = "supabase" | "authing" | (string & {})

export interface IslandAuth {
  /** Returns the host's current (auto-refreshed) subject token for the backend. */
  getSubjectToken: () => Promise<{token: string; type: SubjectTokenType}>
  /**
   * Optional auth-session listener. Hosts that can emit auth changes should
   * wire this so engine can reconnect backend sessions after restored login
   * state lands post-boot.
   */
  onStateChange?: (callback: (event: string, session: {token?: string | null} | null) => void) => unknown
}

export interface DeviceDisplayOutput {
  /** Resolves when the selected device accepts the output; not proof of visible pixels. */
  output(event: Record<string, unknown>): Promise<void> | void
  clear(view: string): Promise<void> | void
}

export interface IslandConfigValues {
  /** Optional selected-device output. No hook retains the inherited Bluetooth path. */
  deviceDisplay?: DeviceDisplayOutput
  /** Current immutable device metrics; undefined restores the inherited model profile. */
  deviceDisplayProfile?: () => import("../utils/display").DisplayProfile | undefined
  /** Active external device adapter; undefined retains the inherited default-model path. */
  deviceCapabilities?: () => import("../types/hardware").Capabilities | undefined
  /** Host-owned ABI aliases, prepended inside each isolated application context. */
  /** Host adapter gate for firmware operations; never grants application permission. */
  supportsDeviceRequest?: (type: string, payload?: Record<string, unknown>) => boolean
  /**
   * AIOS perception (`aios_perception_*` requests: stream / sub / read). The Host
   * implements it on its perception bus; the engine only routes the requests and
   * tells the Host when a miniapp goes away. Absent ⇒ NOT_IMPLEMENTED.
   */
  perception?: {
    request(packageName: string, payload: Record<string, unknown>): Promise<unknown>
    unregistered(packageName: string): void
    /** Trusted phone wake data for this exact code incarnation, consumed by CONNECT_ACK. */
    wakeContext?(packageName: string): unknown
  }
  /**
   * AIOS code Experiences (`aios_code_*` requests: ready / call / done / local
   * event). The Host owns dispatch, ordering and every Hub call; the engine only
   * routes. Absent ⇒ NOT_IMPLEMENTED.
   */
  code?: {
    request(packageName: string, payload: Record<string, unknown>): Promise<unknown>
    unregistered?(packageName: string): void
  }
  readCameraAsset?: (owner: string, assetId: string, offset: number, length: number) => Promise<unknown>
  applicationPrelude?: string
  /** Permit explicitly optional-only local applications to run without a paired device. */
  phoneOnlyApplications?: boolean
  /** Keep local applications alive while another application owns the foreground. */
  concurrentLocalApplications?: boolean
  /** Unified local app focus, input semantics and presentation scheduling. */
  glassInteractions?: boolean
  /** User consent is separate from Manifest declarations and Android/iOS permission state. */
  appPermissions?: {
    granted: (packageName: string, manifest?: PermissionManifest) => string[]
    /** Undefined synchronously keeps the ordinary App path; rejection never grants sensor access. */
    authorize?: AsyncAuthorization
  }
  /** Independent package owners verify installed content before a local launch. */
  packages?: {beforeLaunch: (packageName: string) => Promise<void>}
  /** An independent Host owns its release pin and validates manifests before use. */
  ota?: {
    manifestUrl: string | null
    validateUrl: (url: string) => void
    validateManifest: (manifest: unknown) => void
  }
  /** Independent hosts can identify local storage without issuing remote auth tokens. */
  localIdentity?: () => Promise<string>
  localAppAuth?: LocalAppSessionTokens
  miniappCrashHistory?: CrashControllerOptions["persistence"]
  /** False keeps the local Miniapp runtime independent of speech model installation. */
  localSpeechModels?: boolean
  /** Language of the installed offline speech pack; other explicit languages fail clearly. */
  localSpeechLanguage?: string
  /** Ordinary built-in App speech, synthesized by the Host and played/cancelled by the existing speaker. */
  builtinSpeech?: {
    handles(packageName: string): boolean
    sentences(text: string[]): string[]
    synthesize(packageName: string, text: string, signal: AbortSignal): Promise<import("../services/SentenceTtsPipeline").SentenceAudio>
  }
  /** cloud-v2 core service base URL (defaults resolved by the cloud client). */
  coreUrl?: string
  /** cloud-v2 runtime service base URL. */
  runtimeUrl?: string
  /** OEM identifier (Mentra is OEM #0); reserved for OEM auth/telemetry. */
  oemId?: string
  /**
   * LC3 frame size (bytes) the phone's mic encoder emits — announced to the
   * cloud on connect (20 for G1, 40 for G2, …). Defaults to 20 if unset.
   */
  audioFrameSizeBytes?: number
  /**
   * Dev-only live Metro/LAN host used to repair persisted local-miniapp dev URLs
   * after the laptop changes networks. Omitted in production/OEM builds.
   */
  devServerHost?: () => string | undefined
}

export type IslandAnalytics = (event: string, props?: Record<string, unknown>) => void

/**
 * Named host-UI seams: engine dispatches the runtime request, the host owns the
 * screen/navigation/branding. Keep each entry a single narrow purpose — this is
 * a contract of specific UI capabilities, not a generic runtime-hook bag.
 */
export interface IslandUiSeams {
  /**
   * `session.glasses.requestWifiSetup` — open the host's glasses Wi-Fi setup
   * flow. Absent ⇒ miniapps get NOT_IMPLEMENTED for the request.
   */
  requestWifiSetup?: (reason?: string, packageName?: string) => Promise<void> | void
  /**
   * `session.system.scanQr` — open a phone-camera QR scanner overlay. Must NOT
   * clear miniapp foreground: UI_CLOSE on a live call hangs it up. Absent ⇒
   * miniapps get NOT_IMPLEMENTED.
   */
  scanQr?: (options?: ScanQrOptions) => Promise<ScanQrResult>
}

export interface ScanQrOptions {
  title?: string
  hint?: string
}

export type ScanQrResult = {data: string} | {cancelled: true}

export interface IslandConfigureOptions {
  /** REQUIRED — the only must-have seam. The host owns login; engine owns the rest. */
  auth: IslandAuth
  config?: IslandConfigValues
  analytics?: IslandAnalytics
  ui?: IslandUiSeams
}

let options: IslandConfigureOptions | null = null
let started = false

/**
 * Hand engine its auth + config + analytics. Call once, before `start()`.
 *
 * Reconfiguring a RUNNING runtime is not supported: services capture pieces of
 * this config as they build (e.g. the cloud client's endpoints), so swapping the
 * options mid-run would split-brain the runtime (`getAuth()`/`getConfigValues()`
 * report values the running services never consumed). Ignored with a warning
 * while started; after `stop()`, `configure()` + `start()` begin a fresh cycle.
 */
export function configure(opts: IslandConfigureOptions): void {
  if (started) {
    console.warn("engine.configure() called after engine.start(); ignored — stop() the runtime before reconfiguring")
    return
  }
  options = opts
}

/**
 * Merge host-UI seams after configure/start. UI capabilities (scan overlay,
 * wifi setup) are looked up per request, so this is safe on a running runtime.
 * Used so Metro reloads can attach seams that missed the original configure().
 */
export function updateUiSeams(ui: IslandUiSeams): void {
  if (!options) {
    console.warn("engine.updateUiSeams() called before engine.configure(); ignored")
    return
  }
  options = {...options, ui: {...options.ui, ...ui}}
}

/** Mark the runtime started. Idempotent. */
export async function start(): Promise<void> {
  if (started) return
  if (!options) {
    throw new Error("engine.start() called before engine.configure()")
  }
  started = true
}

/** Tear down. Idempotent. */
export async function stop(): Promise<void> {
  started = false
}

export function isStarted(): boolean {
  return started
}

/** Test-only: wipe configure state so suites can start from a cold host. */
export function resetForTests(): void {
  options = null
  started = false
}

/** The host-supplied auth provider, or null if not configured yet. */
export function getAuth(): IslandAuth | null {
  return options?.auth ?? null
}

export function getConfigValues(): IslandConfigValues {
  return options?.config ?? {}
}

export function getAnalytics(): IslandAnalytics | null {
  return options?.analytics ?? null
}

/** The host-supplied UI seams ({} until configure() provides them). */
export function getUiSeams(): IslandUiSeams {
  return options?.ui ?? {}
}
