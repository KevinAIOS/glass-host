import {realityTiming} from "../diagnostics/reality-timing"
import {realityTimingAccount} from "../diagnostics/reality-timing-account"
/** Phone execution for approved code Experiences. Identity comes from two verified installations. */
import {getAiosRunState, isAiosPaused} from "../aios-run-state"
import {ExplicitTaskGrants, type TaskScope} from "./explicit-task-grants"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {legacyAuthorization} from "./legacy-permissions"
import {File} from "expo-file-system"
import {Platform} from "react-native"
import appRegistry from "../../../modules/engine/src/services/AppRegistry"
import {miniappLauncher} from "../../../modules/engine/src/services/MiniappLauncher"
import {miniappRunningRegistry} from "../../../modules/engine/src/services/MiniappRunningRegistry"
import localMiniappRuntime from "../../../modules/engine/src/services/LocalMiniappRuntime"
import {BgTimer} from "../../../modules/engine/src/utils/timers"
import {currentSession, onSessionChange} from "../data/account"
import {hubSource, subscribeHubSource} from "../data/source"
import {experienceJsonFetch, isPrivateExperienceUrl} from "./experience-json-fetch"
import {packageManager, verifyManagedLaunch} from "../package-native"
import {mediaId} from "../media-native"
import {RemoteSubscriptionBackend} from "./signals/remote-backend"
import type {SubscriptionEvent} from "./contracts"
import {storage} from "../../../modules/engine/src/utils/storage/storage"
import {CODE_SDK_VERSION} from "../../../modules/miniapp/src/experience"
import {MiniappStreamType} from "../../../modules/miniapp/src/protocol"
import {CodeRuntimeHost} from "../code/code-host"
import {CodeCamera, type TakenPhoto} from "../code/code-camera"
import {CodeOutbox, type OutboxItem} from "../code/code-outbox"
import type {CodeConfig, CodeEvent, Kv, MountCode} from "../code/types"
import {codeAudioTrace, type CodeAudioTrace} from "../diagnostics/guardian-trace"

type Identity = {slug: string; digest: string; packageName: string; packageDigest: string; code?: CodeConfig}
const installationDigest = (identity: Identity) => JSON.stringify([identity.digest, identity.packageDigest])
type Wake = {schema_version: "v1alpha"; start_reason: "subscription"; event: SubscriptionEvent}
type Config = {slug: string; digest: string; phone_app?: {package_name: string; version: string; digest: string}; code?: CodeConfig}
/** Device actions the code Host needs; wired by the perception host (photo coordinator, glasses state). */
export interface CodeDevicePorts {
  cameraAvailable(): Promise<boolean>
  takePhoto(owner: string, request: {intent_id: string; max_side?: number; signal: AbortSignal}): Promise<TakenPhoto>
  releasePhoto(owner: string): Promise<void>
  readPhoto(owner: string, photoRef: string): Promise<{base64: string; mime: string}>
}
/** MMKV through the engine's storage helper (synchronous). */
const mmkv: Kv = {
  get: <T>(key: string) => {const result = storage.load<T>(key); return result.is_ok() ? result.value : undefined},
  set: (key, value) => {storage.save(key, value)},
  delete: key => {storage.remove(key)},
}
const bgClock = {now: () => Date.now(), setTimeout: (fn: () => void, ms: number) => BgTimer.setTimeout(fn, ms) as unknown, clearTimeout: (id: unknown) => BgTimer.clearTimeout(id as number)}
/** A silent local notification for code outputs (glasses not needed). */
async function postNotification(item: {slug: string; title?: string; text: string}, current: () => boolean): Promise<"posted" | "discarded"> {
  if (!current()) return "discarded"
  const Notifications = await import("expo-notifications")
  if (!current()) return "discarded"
  const permission = await Notifications.getPermissionsAsync()
  if (!current()) return "discarded"
  if (!permission.granted && !(await Notifications.requestPermissionsAsync()).granted) return "discarded"
  if (!current()) return "discarded"
  await Notifications.scheduleNotificationAsync({content: {title: (item.title || item.slug).slice(0, 40), body: item.text.slice(0, 500), sound: false}, trigger: null})
  return "posted"
}

export class PhoneExperienceHost {
  readonly backend: RemoteSubscriptionBackend
  /** Handler dispatch for code Experiences (契约 v1). */
  readonly code: CodeRuntimeHost
  readonly outbox: CodeOutbox
  private mountedInstallations = new Map<string, string>()
  private identities = new Map<string, Identity>()
  private pendingWake = new Map<string, Wake>()
  private requests = new Map<string, string>()
  private removers: Array<() => void> = []
  private sensorDiagnostics = new Map<string, Set<string>>()
  private epoch = 0
  private started = false
  private restoreTasks = true
  private readonly explicitAttempts = new Map<string, number>()
  private readonly explicitGrants = new ExplicitTaskGrants(mmkv)
  // Resume boundary uses only the existing Hub clock header, never device wall time.
  private resumeOutputCutoff?: number
  private refreshing?: Promise<void>
  private stopRetryOwners = new Set<string>()
  private stopping: Promise<void> = Promise.resolve()
  private activeRequests = new Set<AbortController>()
  constructor(private readonly invalidate: (owner: string) => void, private readonly report: (error: unknown) => void, device?: CodeDevicePorts) {
    const waitEnabled = () => {
      // lanFetch's private IPv4 native bridge only races cancellation; it
      // cannot yet abort the underlying native socket. Keep that path polling.
      const config = hubSource().config
      if (config.kind !== "http") return false
      if (Platform.OS !== "android") return true
      try {new URL(config.baseUrl); return !isPrivateExperienceUrl(config.baseUrl)} catch {return false}
    }
    this.code = new CodeRuntimeHost({
      request: (path, method, body, options) => this.request(path, method, body, options?.signal, options?.timeoutMs),
      kv: mmkv, clock: bgClock,
      app: {
        ensure: async owner => {
          const epoch = this.epoch
          this.assertActive(epoch)
          await miniappLauncher.ensureRunning(owner)
          this.assertActive(epoch)
          await localMiniappRuntime.waitForConnect(owner, 10_000)
          this.assertActive(epoch)
        },
        restart: async owner => {if (miniappRunningRegistry.has(owner)) await miniappLauncher.stop(owner)},
        deliver: (owner, dispatch) => {this.assertActive(); return localMiniappRuntime.deliverEvent(owner, MiniappStreamType.CODE_EVENT, dispatch)},
      },
      local: {
        trace: value => {
          const sdk = BluetoothSdk as typeof BluetoothSdk & {bindRuntimeFrameTrace?: (traceId: string, sessionId: string, runId: string) => boolean}
          for (const traceId of value.traceIds) sdk.bindRuntimeFrameTrace?.(traceId, value.sessionId, value.runId)
        },
        speechStage: (trace, stage) => this.speechStage(trace, stage),
        prepareSpeech: async (owner, text, audioUrl, trace) => {
          const epoch = this.epoch
          this.assertActive(epoch)
          const audio = await localMiniappRuntime.hostPrepareSpeech(owner, text, audioUrl, trace)
          if (!this.active() || epoch !== this.epoch) {
            await audio.cleanup()
            throw new Error("AIOS_PAUSED")
          }
          return {
            play: nextTrace => {
              if (!this.active() || epoch !== this.epoch) return Promise.resolve("discarded" as const)
              return audio.play(nextTrace)
            },
            cleanup: () => audio.cleanup(),
          }
        },
        speak: async (owner, text, trace) => {
          this.assertActive()
          const result = await localMiniappRuntime.hostSpeak(owner, text, trace)
          return result.ok ? (result.completed ? "played" : "interrupted") : "discarded"
        },
        notify: item => this.notify(item),
        ...(device ? {readPhoto: (owner: string, ref: string) => device.readPhoto(owner, ref)} : {}),
      },
      ...(device ? {camera: (host: CodeRuntimeHost) => new CodeCamera({
        kv: mmkv, now: () => host.now(), setTimeout: bgClock.setTimeout, clearTimeout: bgClock.clearTimeout,
        available: () => device.cameraAvailable(),
        permitted: async owner => (await this.sensorUse(owner, "aios.permission.camera", mediaId()).catch(() => false)) === true,
        take: (owner, request) => device.takePhoto(owner, request),
        release: owner => device.releasePhoto(owner),
      })} : {}),
      unmount: async owner => {
        await this.code.unmounted(owner, "suspended")
        await this.backend.unmount(owner)
      },
      userId: () => currentSession()?.userId ?? null,
      report,
    })
    this.outbox = new CodeOutbox({
      request: (path, method, body, options) => this.request(path, method, body, options?.signal, options?.timeoutMs),
      clock: bgClock, kv: mmkv, waitEnabled,
      notify: (item: OutboxItem) => this.acceptOutputAt(item.created_at_ms) ? this.notify(item) : Promise.resolve("discarded"),
      enabled: () => this.active() && !!currentSession()?.token && hubSource().config.kind === "http",
      report,
    })
    this.backend = new RemoteSubscriptionBackend({
      onRealityReceipt: (delivery, lease, notificationOnly, receivedAt) => realityTiming.received(realityTimingAccount(), delivery, lease, receivedAt, notificationOnly),
      request: (path, method, body, signal) => this.request(path, method, body, signal),
      waitEnabled,
      hostSdk: CODE_SDK_VERSION,
      isCode: owner => !!this.identities.get(owner)?.code,
      onMounted: (owner, result) => {
        if (!this.active()) return
        const code = result.code as MountCode | undefined
        if (!this.identities.get(owner)?.code || !code || typeof code.mount_id !== "string") return
        const previous = this.mountedInstallations.get(owner)
        this.mountedInstallations.set(owner, code.installation)
        this.code.mounted(owner, code, previous === undefined ? "enabled" : previous === code.installation ? "lease" : "upgrade")
      },
      onReality: (owner, event, epoch) => this.active() ? this.code.realityEvent(owner, event, epoch) : {accepted: false, reason: "HOST_INACTIVE"},
      onCode: (slug, event) => {
        if (!this.active()) return
        const epoch = this.epoch
        if ((event as CodeEvent).type === "output" && !this.acceptOutputAt((event as CodeEvent).at_ms)) return
        const output = (event as CodeEvent).data as {output_ref?: unknown} | undefined
        if (typeof output?.output_ref === "string") {
          const trace = codeAudioTrace(slug, output.output_ref, (event as CodeEvent & {diagnostic?: unknown}).diagnostic)
          if (trace) this.speechStage(trace, "guardian_output_received")
        }
        // A server-only package can push before the next library refresh. Validate its
        // enabled account installation before accepting private audio preparation.
        void (async () => {
          if (!this.code.slotBySlug(slug)) await this.refresh()
          if (epoch === this.epoch && this.active()) this.code.hubCodeEvent(slug, event as CodeEvent)
        })().catch(this.report)
      },
      onEpoch: () => this.code.epochChanged(),
      resolve: owner => this.resolve(owner),
      onWake: (owner, context) => this.wake(owner, context as Wake),
      onInvalidated: owners => {
        for (const owner of owners) void this.code.unmounted(owner, "lease_lost")
        this.epoch++
        this.cancelRequests()
        this.refreshing = undefined
        const stops = [this.stopping]
        for (const owner of owners) {
          this.requests.delete(owner); this.pendingWake.delete(owner); this.invalidate(owner)
          if (miniappRunningRegistry.has(owner)) stops.push(this.stopApp(owner).then(() => undefined).catch(this.report))
        }
        this.stopping = Promise.all(stops).then(() => undefined)
      },
      onError: report,
      timers: {setTimeout: (fn, ms) => BgTimer.setTimeout(fn, ms), clearTimeout: id => BgTimer.clearTimeout(id as number)},
    })
  }
  /** Resume infrastructure without restoring old local tasks or replaying old output. */
  setTaskRestore(restore: boolean) {
    this.restoreTasks = restore
    this.resumeOutputCutoff = undefined
  }
  async allowExplicitLaunch(owner: string) {
    this.assertActive()
    if (!this.declared(owner)) return
    const epoch = this.epoch, generation = getAiosRunState().generation
    const attempt = (this.explicitAttempts.get(owner) ?? 0) + 1
    this.explicitAttempts.set(owner, attempt)
    const scope = this.taskScope()
    await this.refresh()
    this.assertActive(epoch)
    if (this.explicitAttempts.get(owner) !== attempt || generation !== getAiosRunState().generation || JSON.stringify(scope) !== JSON.stringify(this.taskScope())) throw new Error("EXPERIENCE_RUN_EXPIRED")
    const identity = await this.resolve(owner)
    this.assertActive(epoch)
    if (this.explicitAttempts.get(owner) !== attempt || generation !== getAiosRunState().generation || JSON.stringify(scope) !== JSON.stringify(this.taskScope())) throw new Error("EXPERIENCE_RUN_EXPIRED")
    if (!identity) throw new Error("EXPERIENCE_INSTALLATION_NOT_APPROVED")
    // Legacy hosts without durable pause epochs retain their pre-pause behavior,
    // but can never write a grant usable for recovery after pause.
    if (!scope) {
      if (this.restoreTasks) return
      throw new Error("EXPERIENCE_INSTALLATION_NOT_APPROVED")
    }
    this.explicitGrants.grant(owner, installationDigest(identity), scope)
    await this.mountIdentity(owner, identity)
  }
  /** Called only for an explicit user stop, not engine teardown/crash. */
  revokeExplicitLaunch(owner: string) {
    this.explicitAttempts.set(owner, (this.explicitAttempts.get(owner) ?? 0) + 1)
    this.explicitGrants.revoke(owner)
  }
  private taskScope(): TaskScope | null {
    const config = hubSource().config, session = currentSession(), pauseEpoch = getAiosRunState().pauseEpoch
    if (config.kind !== "http" || !session?.userId || !Number.isSafeInteger(pauseEpoch) || pauseEpoch! < 0) return null
    return {source: config.baseUrl, userId: session.userId, pauseEpoch: pauseEpoch!}
  }
  private acceptsOwner(owner: string) {
    const identity = this.identities.get(owner)
    return this.restoreTasks || (!!identity && this.explicitGrants.allows(owner, installationDigest(identity), this.taskScope()))
  }
  private acceptOutputAt(at: number) {
    return this.restoreTasks || (this.resumeOutputCutoff !== undefined && Number.isFinite(at) && at > this.resumeOutputCutoff)
  }
  private active() {return this.started && !isAiosPaused()}
  private assertActive(epoch = this.epoch) {
    if (!this.active() || epoch !== this.epoch) throw new Error("AIOS_PAUSED")
  }
  private notify(item: {slug: string; title?: string; text: string}) {
    const epoch = this.epoch
    return postNotification(item, () => this.active() && epoch === this.epoch)
  }
  /** A deliberate stop: the code Host must not count it as a crash. */
  private speechStage(trace: CodeAudioTrace, stage: string) {
    try {
      const token = `guardian_${trace.outputId}`
      BluetoothSdk.setRuntimeSpeechTrace?.(token, trace.outputId, trace.runId, trace.sessionId, false)
      BluetoothSdk.markRuntimeSpeechStage?.(token, stage)
    } catch { /* Diagnostics must not delay or reject delivery. */ }
  }
  private stopApp(owner: string): Promise<void> {
    this.code.stopping(owner)
    return miniappLauncher.stop(owner).then(() => undefined)
  }
    private cancelRequests() {
    for (const abort of this.activeRequests) abort.abort()
    this.activeRequests.clear()
  }
  async request<T = unknown>(path: string, method = "GET", body?: unknown, signal?: AbortSignal, timeoutMs = 12_000): Promise<T> {
    this.assertActive()
    const session = currentSession(), config = hubSource().config, epoch = this.epoch
    if (!session?.token || config.kind !== "http") throw Object.assign(new Error("PHONE_AUTH_REQUIRED"), {status: 401})
    const abort = new AbortController()
    const cancelled = () => abort.abort()
    signal?.addEventListener("abort", cancelled, {once: true})
    if (signal?.aborted) abort.abort()
    this.activeRequests.add(abort)
    const timer = BgTimer.setTimeout(() => abort.abort(), timeoutMs)
    try {
      if (abort.signal.aborted) throw new Error("Request aborted")
      const response = await experienceJsonFetch(config.baseUrl.replace(/\/$/, "") + path, {
        method, headers: {Authorization: `Bearer ${session.token}`, "Content-Type": "application/json"},
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}), signal: abort.signal,
      })
      const result = await response.json()
      this.assertActive(epoch)
      if (abort.signal.aborted) throw new Error("Request aborted")
      const current = hubSource().config
      if (epoch !== this.epoch || currentSession()?.token !== session.token || current.kind !== "http" || current.baseUrl !== config.baseUrl)
        throw Object.assign(new Error("PHONE_AUTH_CHANGED"), {status: 401})
      // Code Experiences read the Hub clock (契约 §4.3 s.now()).
      const hubNow = Number(response.headers?.get?.("X-AIOS-Now"))
      if (Number.isFinite(hubNow) && hubNow > 0) {
        this.code?.hubNow(hubNow)
        if (!this.restoreTasks && this.resumeOutputCutoff === undefined) this.resumeOutputCutoff = hubNow
      }

      if (!response.ok) throw Object.assign(new Error(result?.error?.message ?? result?.detail ?? `HTTP ${response.status}`), {status: response.status, code: result?.error?.code ?? result?.detail})
      return result as T
    } finally {BgTimer.clearTimeout(timer);signal?.removeEventListener("abort", cancelled);this.activeRequests.delete(abort)}
  }
  /** A declaration makes this a code Experience; ordinary Apps retain their existing path. */
  private declared(owner: string) {
    const record = packageManager.list().find(p => p.packageName === owner)
    const version = record?.versions.find(v => v.version === record.active)
    if (!record || !version) return null
    const manifest = JSON.parse(new File(appRegistry.getBundleDir(owner, version.version), "miniapp.json").textSync())
    if (!manifest.experience && !version.files["experience.json"]) return null
    return {record, version}
  }
  async resolve(owner: string): Promise<Identity | null> {
    this.assertActive()
    const declared = this.declared(owner)
    if (!declared) return null
    if (!declared.record.enabled || !appRegistry.isEnabled(owner)) throw new Error("EXPERIENCE_NOT_ENABLED")
    if (!this.identities.has(owner)) await this.refresh()
    const identity = this.identities.get(owner)
    if (!identity || identity.packageDigest !== declared.version.digest) throw new Error("EXPERIENCE_INSTALLATION_NOT_APPROVED")
    return identity
  }
  async programBinding(owner: string): Promise<{experience_slug: string; mount_id: string}> {
    const identity=await this.resolve(owner)
    const mount=this.backend.mountId(owner)
    if(!identity?.code||!this.acceptsOwner(owner)||!mount)throw Error("EXPERIENCE_INSTALLATION_NOT_APPROVED")
    return {experience_slug:identity.slug,mount_id:mount}
  }
  refresh(): Promise<void> {
    if (!this.active()) return Promise.resolve()
    if (this.refreshing) return this.refreshing
    const epoch = this.epoch
    const current = () => epoch === this.epoch && this.active()
    const task = (async () => {
      const candidates = packageManager.list().map(p => this.declared(p.packageName)).filter(v => v?.record.enabled)
      const next = new Map<string, Identity>()
      const serverOutputs: Array<{slug: string; config: CodeConfig}> = []
      {
        const library = await this.request<{products: Array<{kind: string; product_id: string; installed: boolean; enabled: boolean}>}>("/api/v1/platform/library")
        if (!current()) return
        for (const product of library.products) {
          if (product.kind !== "experience" || !product.installed || !product.enabled) continue
          const config = await this.request<Config>(`/api/v1/platform/products/${encodeURIComponent(product.product_id)}/experience-config`)
          if (!current()) return
          if (config.code?.server && !config.code.phone) serverOutputs.push({slug: config.slug, config: config.code})
          // Server-only output has no local App to verify or mount.
          const app = config.phone_app ?? (config.code?.phone ? {package_name: config.code.phone.package_name, version: config.code.phone.version, digest: config.code.phone.digest} : undefined)
          if (!app) continue
          const local = candidates.find(p => p?.record.packageName === app.package_name && p.version.version === app.version && p.version.digest === app.digest)
          if (!local) continue
          await verifyManagedLaunch(app.package_name)
          if (!current()) return
          if (next.has(app.package_name)) throw new Error("AMBIGUOUS_EXPERIENCE_PACKAGE")
          next.set(app.package_name, {slug: config.slug, digest: config.digest, packageName: app.package_name, packageDigest: app.digest, ...(config.code?.phone ? {code: config.code} : {})})
        }
      }
      if (!current()) return
      for (const [owner, previous] of this.identities) {
        if (JSON.stringify(next.get(owner)) !== JSON.stringify(previous)) {
          await this.code.unmounted(owner, "disabled")
          if (!current()) return
          this.invalidate(owner)
          // Gone from the enabled library = turned off (or uninstalled): a later enable clears a suspension.
          this.code.forget(owner, {disabled: !next.has(owner)})
          this.mountedInstallations.delete(owner)
          await this.backend.unmount(owner)
          if (!current()) return
          this.requests.delete(owner); this.pendingWake.delete(owner)
          if (miniappRunningRegistry.has(owner)) await this.stopApp(owner)
          if (!current()) return
        }
      }
      this.code.reconcileServerOutputs(serverOutputs)
      this.identities = next
      this.explicitGrants.reconcile(new Map([...next].map(([owner, identity]) => [owner, installationDigest(identity)])), this.taskScope())
      for (const [owner, identity] of next) {
        if (!current()) return
        if (!this.acceptsOwner(owner)) continue
        await this.mountIdentity(owner, identity)
      }
    })().finally(() => {if (this.refreshing === task) this.refreshing = undefined})
    this.refreshing = task
    return task
  }
  private async mountIdentity(owner: string, identity: Identity) {
    this.assertActive()
    if (!this.acceptsOwner(owner)) return
    if (identity.code) {
      this.code.register(owner, identity.slug, identity.code)
      // Crash suspension still requires the existing disable/enable recovery.
      if (this.code.isSuspended(identity.slug)) return
    }
    const result = await this.backend.mount(owner)
    if (!result.ok) this.report(new Error(result.error.message))
  }
  private reset(strict = false) {
    this.sensorDiagnostics.clear()
    this.epoch++
    this.cancelRequests()
    if (!this.restoreTasks) this.resumeOutputCutoff = undefined
    this.refreshing = undefined
    const owners = [...new Set([...this.identities.keys(), ...this.stopRetryOwners])]
    this.code.reconcileServerOutputs([])
    for (const owner of owners) this.code.forget(owner)
    this.mountedInstallations.clear()
    this.identities.clear(); this.pendingWake.clear(); this.requests.clear(); this.backend.reset()
    const stops: Promise<void>[] = [this.stopping.catch(this.report)]
    for (const owner of owners) {
      this.invalidate(owner)
      if (miniappRunningRegistry.has(owner) || this.stopRetryOwners.has(owner)) stops.push(this.stopApp(owner).then(() => {this.stopRetryOwners.delete(owner)}).catch(error => {this.stopRetryOwners.add(owner); this.report(error); if (strict) throw error}))
    }
    this.stopping = Promise.all(stops).then(() => undefined)
  }
  start() {
    if (this.started || isAiosPaused()) return
    this.started = true
    this.backend.start()
    this.outbox.start()
    const refresh = () => {if (currentSession()?.token) void this.refresh().catch(this.report)}
    this.removers.push(onSessionChange(() => {this.reset(); this.outbox.reset(); refresh()}), subscribeHubSource(() => {this.reset(); this.outbox.reset(); refresh()}))
    this.removers.push(appRegistry.subscribe(refresh), packageManager.subscribe(refresh))
    const timer = BgTimer.setInterval(refresh, 10_000)
    this.removers.push(() => BgTimer.clearInterval(timer))
    refresh()
  }
  stop() {
    if (!this.started) {
      if (this.stopRetryOwners.size) {this.reset(true); void this.stopping.catch(this.report)}
      return this.stopping
    }
    this.started = false
    for (const off of this.removers.splice(0)) off()
    this.outbox.stop()
    this.reset(true); this.backend.close()
    void this.stopping.catch(this.report)
    return this.stopping
  }
  async beforeLaunch(owner: string) {
    this.assertActive()
    if (!this.declared(owner)) return
    if (!this.acceptsOwner(owner)) throw new Error("AIOS_TASK_REQUIRES_EXPLICIT_LAUNCH")
    const epoch = this.epoch
    await this.stopping
    if (epoch !== this.epoch || !this.active()) throw new Error("EXPERIENCE_RUN_EXPIRED")
    const identity = await this.resolve(owner)
    if (epoch !== this.epoch || !this.active()) throw new Error("EXPERIENCE_RUN_EXPIRED")
    if (!identity) return
    if (this.backend.runId(owner)) return
    const requestId = this.requests.get(owner) ?? mediaId()
    this.requests.set(owner, requestId)
    const result = await this.backend.beginRun(owner, requestId)
    if (!result.ok) {
      if (this.requests.get(owner) === requestId) this.requests.delete(owner)
      throw new Error(result.error.message)
    }
    if (epoch !== this.epoch || !this.active() || this.requests.get(owner) !== requestId) throw new Error("EXPERIENCE_RUN_EXPIRED")
  }
  unregistered(owner: string) {
    this.requests.delete(owner); this.pendingWake.delete(owner)
    this.backend.removeOwner(owner)
  }
  takeWake(owner: string): Wake | null {
    const context = this.pendingWake.get(owner) ?? null
    this.pendingWake.delete(owner)
    return context
  }
  private async wake(owner: string, context: Wake) {
    if (!this.acceptsOwner(owner)) return
    const epoch = this.epoch
    if (!await this.resolve(owner)) throw new Error("EXPERIENCE_NOT_INSTALLED")
    if (epoch !== this.epoch || !this.active()) return
    const running = miniappRunningRegistry.has(owner)
    if (!running) this.pendingWake.set(owner, context)
    let requestId: string | undefined
    let runId: string | null = null
    try {
      await this.beforeLaunch(owner)
      requestId = this.requests.get(owner)
      runId = this.backend.runId(owner)
      if (epoch !== this.epoch || !this.active() || !runId) return
      await miniappLauncher.ensureRunning(owner)
      if (epoch !== this.epoch || !this.active() || this.requests.get(owner) !== requestId || this.backend.runId(owner) !== runId) return
      await localMiniappRuntime.waitForConnect(owner, 10_000)
      if (epoch !== this.epoch || !this.active() || this.requests.get(owner) !== requestId || this.backend.runId(owner) !== runId) return
      if (running) localMiniappRuntime.deliverEvent(owner, "aios_perception_event", context.event)
    } catch (error) {
      if (this.pendingWake.get(owner) === context) this.pendingWake.delete(owner)
      if (epoch === this.epoch && requestId && this.requests.get(owner) === requestId && this.backend.runId(owner) === runId) {
        this.requests.delete(owner)
        await this.backend.endRun(owner)
      }
      throw error
    }
  }
  readonly authorizeLegacy = legacyAuthorization({
    declared: owner => this.identities.has(owner) || this.requests.has(owner) || this.declared(owner) !== null,
    sensorUse: (owner, permission, useId) => this.sensorUse(owner, permission, useId),
  })
  private sensorDenied(owner: string, reason: string): false {
    let seen = this.sensorDiagnostics.get(owner)
    if (!seen) {
      if (this.sensorDiagnostics.size >= 128) this.sensorDiagnostics.delete(this.sensorDiagnostics.keys().next().value!)
      seen = new Set(); this.sensorDiagnostics.set(owner, seen)
    }
    if (!seen.has(reason)) {
      seen.add(reason)
      try {console.info("AIOS_SENSOR_USE_DIAGNOSTIC", JSON.stringify({reason}))} catch { /* Logging cannot affect authorization. */ }
    }
    return false
  }
  async sensorUse(owner: string, permission: string, useId: string): Promise<boolean | undefined> {
    const epoch = this.epoch
    const identity = await this.resolve(owner)
    if (epoch !== this.epoch) return this.sensorDenied(owner, "epoch_changed")
    if (!this.active()) return this.sensorDenied(owner, "inactive")
    if (!identity) return undefined
    const sensor = permission === "aios.permission.location_coarse" ? "aios.permission.location" : permission
    if (!["aios.permission.camera", "aios.permission.microphone", "aios.permission.location"].includes(sensor)) return undefined
    const lease = await this.backend.source(), runId = this.backend.runId(owner)
    if (epoch !== this.epoch) return this.sensorDenied(owner, "epoch_changed")
    if (!this.active()) return this.sensorDenied(owner, "inactive")
    if (!lease) return this.sensorDenied(owner, "no_lease")
    if (!runId) return this.sensorDenied(owner, "no_run")
    if (!miniappRunningRegistry.has(owner)) return this.sensorDenied(owner, "not_running")
    const result = await this.request<{ok: boolean; allowed: boolean}>(`/api/v1/phone/experiences/${encodeURIComponent(identity.slug)}/sensor-use`, "POST", {
      permission: sensor, use_id: useId, lease_id: lease.lease_id, run_id: runId,
    })
    if (!this.active()) return this.sensorDenied(owner, "inactive")
    if (epoch !== this.epoch) return this.sensorDenied(owner, "epoch_changed")
    if (!result.ok) {this.sensorDenied(owner, "response_not_ok"); return result.ok}
    if (!result.allowed) {this.sensorDenied(owner, "response_not_allowed"); return result.allowed}
    // The cached TTL can expire during sensor-use while Hub heartbeats keep the
    // same lease alive. Refresh once through the existing single-flight source;
    // this adds a GET only at expiry, never grants a replacement lease authority.
    let current = this.backend.currentSource()
    if (!current) current = await this.backend.source()
    if (!this.active()) return this.sensorDenied(owner, "inactive")
    if (epoch !== this.epoch) return this.sensorDenied(owner, "epoch_changed")
    if (current?.lease_id !== lease.lease_id || this.backend.currentSource()?.lease_id !== lease.lease_id) return this.sensorDenied(owner, "post_lease_changed")
    if (this.backend.runId(owner) !== runId) return this.sensorDenied(owner, "post_run_changed")
    this.sensorDiagnostics.delete(owner)
    return result.allowed
  }
}
