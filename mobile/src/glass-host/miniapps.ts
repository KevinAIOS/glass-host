import {createX3MiniappPhotoReader} from "./x3/miniapp-photo"
import {ensureX3DevicePermission} from "./x3/display-permission"
import {confirmX3CameraAccess, confirmX3DisplayAccess} from "./x3/confirmation"
import {readMediaChunk} from "./media-native"
import {createPhoneX3Display, x3SupportsRequest} from "./x3/display"
import {hostPlatform, hostPermissions, x3Host} from "./platform"
import localDisplayManager from "../../modules/engine/src/services/LocalDisplayManager"
import {Platform} from "react-native"
import {isAiosPaused} from "./aios-run-state"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import {getModelCapabilities} from "../../modules/engine/src/types/hardware"
import Crust from "@mentra/crust"
import {appDataSessions} from "./data-sessions"
import {ensureApplicationSystemPermission} from "./application-system-permission"
import {DeviceTypes} from "../../modules/engine/src/types/enums"
import {metaSupportsRequest} from "../../../aios/adapters/meta/request-policy"
import {isMetaSelected, readMetaPhoto} from "./meta-services"
import {isMentraSelected, isX3Selected} from "./device-route"
import localSttFallbackCoordinator from "../../modules/engine/src/services/LocalSttFallbackCoordinator"
import sttModelManager from "../../modules/engine/src/services/STTModelManager"
import ttsModelManager from "../../modules/engine/src/services/TTSModelManager"
import {builtinAssistantSpeech} from "./builtin-assistant-speech-native"
import {startNativeApps, stopNativeApps, nativeGranted, nativeAppEngine} from "./native-apps"
import {storage as crashStorage, StorageValueNotFoundError} from "../../modules/engine/src/utils/storage/storage"
import "react-native-get-random-values"
import {HubAppSessionTokens} from "./app-session-tokens"
import {currentSession, onSessionChange} from "./data/account"
import {hubSource} from "./data/source"
import {lanFetch} from "./data/lan-fetch"
import {recordSessionSnapshot} from "./session-diagnostics"
import {AIOS_BACKGROUND_BRIDGE} from "./aios-sdk-bridge"
import {appPermissionAsker, appPermissionPolicy, appPermissions, currentPermissionManifest} from "./app-permissions-native"
import type {AppPermission} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {createOtaPolicy} from "./ota-policy"
import {perceptionHost} from "./perception/host"
import {Asset} from "expo-asset"
import {BUNDLED_MINIAPPS} from "../generated/bundledMiniapps"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"

import appRegistry from "../../modules/engine/src/services/AppRegistry"
import {miniappRunningRegistry} from "../../modules/engine/src/services/MiniappRunningRegistry"
import {miniappLauncher} from "../../modules/engine/src/services/MiniappLauncher"
import {ensureMiniappEngine, getMiniappEngine, stopMiniappEngine} from "../../modules/engine/src/services/MiniappEngine"
import localMiniappRuntime from "../../modules/engine/src/services/LocalMiniappRuntime"
import {startDeviceEventRouter, stopDeviceEventRouter} from "../../modules/engine/src/services/DeviceEventRouter"
import {useAppStatusStore} from "../../modules/engine/src/stores/apps"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {useSettingsStore} from "../../modules/engine/src/stores/settings"
import {packageManager, verifyManagedLaunch} from "./package-native"
import {configure} from "../../modules/engine/src/runtime/bootstrap"
import {localIdentity} from "./local-service-bridge"
import {localPhotoDelivery, phonePhotoCoordinator} from "./device-resources"
import {startPhoneMiniappEvents, stopPhoneMiniappEvents} from "../../modules/engine/src/services/PhoneMiniappEvents"
import {
  startPhoneNotificationsSync,
  stopPhoneNotificationsSync,
} from "../../modules/engine/src/services/PhoneNotificationsSync"

// Payload-aware subscription policy never enables inherited sensors for X3.
export const selectedDeviceSupportsRequest = (type: string, payload?: Record<string, unknown>) => isX3Selected()
  ? x3SupportsRequest(type, payload)
  : isMentraSelected() || (isMetaSelected() && metaSupportsRequest(type))

const x3MiniappDisplay = createPhoneX3Display({
  selected: isX3Selected,
  platform: () => hostPlatform.getSnapshot(),
  permissions: () => hostPermissions.snapshot(),
  subscribePermissions: hostPermissions.subscribe,
  report: error => console.warn("AIOS_X3_DISPLAY_REVOKE", String(error)),
  controller: x3Host.controller,
  focus: () => localDisplayManager.inputFocus(),
  forward: (stream, value) => localMiniappRuntime.forwardEvent(stream, value),
  now: Date.now,
})

export const FIXTURE_PACKAGE = "local.aios.platform.fixture"
let lifecycle = Promise.resolve()
let lifecycleEpoch = 0
function assertActive(epoch = lifecycleEpoch): void {
  if (isAiosPaused() || epoch !== lifecycleEpoch) throw new Error("AIOS_PAUSED")
}
// 小程序的令牌：本机占位 + 用 Hub 的登录去后端换「只给这个包用」的 App 令牌。
export const localAppAuth = new HubAppSessionTokens({
  random: () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  hubToken: () => currentSession()?.token || undefined,
  deviceId: () => localIdentity.get(),
  baseUrl: () => {
    const config = hubSource().config
    return config.kind === "http" ? config.baseUrl : undefined
  },
  fetch: lanFetch,
})
// 换了人（登出、另一个号登录），替上一个人换来的令牌一张都不能再发。
let miniappOwner = currentSession()?.userId ?? null
onSessionChange((next) => {
  localAppAuth.forget()
  const owner = next?.userId ?? null
  if (owner !== miniappOwner) void stopLocalMiniapps().catch(console.error)
  miniappOwner = owner
})

let started = false
const subscriptions: Array<() => void> = []
appPermissionAsker.configure({
  system: (permission) => ensureApplicationSystemPermission(permission),
  // A grant given while the App runs: its native context was spawned with the
  // old permission set, so it is restarted with the new one.
  restart: async (packageName) => {
    await stopLocalApp(packageName)
    await launchLocalApp(packageName)
  },
})

/** Keep the AIOS Host's local packages in step with the APK's bundled releases. */
async function installBundledLocalMiniapps(epoch: number): Promise<void> {
  for (const moduleId of BUNDLED_MINIAPPS) {
    assertActive(epoch)
    const asset = Asset.fromModule(moduleId)
    const base = asset.name.replace(/\.zip$/i, "")
    const separator = base.lastIndexOf("-")
    const name = base.slice(0, separator)
    const version = base.slice(separator + 1)
    if (separator < 1 || !name.startsWith("local.aios.") || !version) continue
    if (appRegistry.getInstalledVersions(name).includes(version)) continue
    try {
      await asset.downloadAsync()
      assertActive(epoch)
      if (!asset.localUri) throw new Error("Bundled package unavailable")
      const result = await appRegistry.installFromLocalZip(asset.localUri)
      if (result.is_error()) throw result.error
      if (result.value.packageName !== name || result.value.version !== version)
        throw new Error("Bundled package identity mismatch")
      console.info(`AIOS bundled App updated: ${name}@${version}`)
    } catch (error) {
      console.error(`AIOS bundled App update failed: ${name}@${version}`, error)
    }
  }
}

export function startLocalMiniapps(options: {restoreTasks?: boolean} = {}): Promise<void> {
  if (isAiosPaused()) return Promise.resolve()
  const epoch = lifecycleEpoch
  lifecycle = lifecycle
    .catch(() => {})
    .then(async () => {
      if (isAiosPaused() || epoch !== lifecycleEpoch || started) return
      perceptionHost().experiences.setTaskRestore(options.restoreTasks !== false)
      localIdentity.get()
      // Both the miniapp JS store and WebView profile use the signed-in account.
      // The lifecycle queue first stops any previous account's running apps.
      await Crust.mentraJsSetStorageAccount(currentSession()?.userId ?? `device-${localIdentity.get()}`)
      assertActive(epoch)
      configure({
        auth: {
          getSubjectToken: async () => {
            throw new Error("Local Host has no remote subject token")
          },
        },
        config: {
          localIdentity: async () => localIdentity.get(),
          localAppAuth,
          miniappCrashHistory: {
            load: (name) => {
              const result = crashStorage.load<unknown>(`aios.crash.v1.${name}`)
              if (result.is_ok()) return result.value
              if (result.error instanceof StorageValueNotFoundError) return null
              throw result.error
            },
            save: (name, value) => {
              const result = crashStorage.save(`aios.crash.v1.${name}`, value)
              if (result.is_error()) throw result.error
            },
          },
          localSpeechModels: true,
          localSpeechLanguage: "zh-CN",
          builtinSpeech: builtinAssistantSpeech,
          readCameraAsset: (owner, id, offset, length) => {
            if (!isX3Selected()) return readMetaPhoto(owner, id, offset, length)
            return createX3MiniappPhotoReader({
              context: () => ({active: started && epoch === lifecycleEpoch && !isAiosPaused(),
                selected: isX3Selected(), platform: hostPlatform.getSnapshot(), permissions: hostPermissions.snapshot(),
                session: x3Host.controller.identity(), snapshot: x3Host.controller.snapshot()}),
              subscribePermissions: hostPermissions.subscribe, read: readMediaChunk,
            })(owner, id, offset, length)
          },
          deviceCapabilities: () => isMetaSelected()
            ? getModelCapabilities(useGlassesStore.getState().connection.state === "connected" ? DeviceTypes.META_RAYBAN : DeviceTypes.NONE)
            : isX3Selected() ? x3MiniappDisplay.capabilities() : undefined,
          get deviceDisplay() {return isX3Selected() ? x3MiniappDisplay.output : undefined},
          deviceDisplayProfile: () => isX3Selected() ? x3MiniappDisplay.displayProfile() : undefined,
          supportsDeviceRequest: selectedDeviceSupportsRequest,
          applicationPrelude: AIOS_BACKGROUND_BRIDGE,
          phoneOnlyApplications: true,
          concurrentLocalApplications: true,
          glassInteractions: true,
          packages: {
            beforeLaunch: async (name) => {
              assertActive(epoch)
              if (nativeAppEngine.owns(name)) throw new Error("PACKAGE_ID_IN_USE")
              await verifyManagedLaunch(name)
              assertActive(epoch)
              await perceptionHost().experiences.beforeLaunch(name)
              assertActive(epoch)
            },
          },
          appPermissions: {
            granted: (name, manifest) => nativeGranted(name) ?? appPermissionPolicy.granted(name, manifest),
            authorize: (owner, required, context) => perceptionHost().experiences.authorizeLegacy(owner, required, context),
          },
          ota: createOtaPolicy(process.env.EXPO_PUBLIC_AIOS_OTA_MANIFEST_URL ?? null),
          // AIOS perception (stream / sub / read) is answered by the Host's perception bus.
          perception: {
            request: (name, payload) => {assertActive(epoch); return perceptionHost().miniapps.request(name, payload)},
            unregistered: (name) => {perceptionHost().miniapps.unregistered(name); perceptionHost().experiences.unregistered(name)},
            wakeContext: name => perceptionHost().experiences.takeWake(name),
          },
          // Code Experiences (契约 v1): handler dispatch and session.* live in the Host's CodeRuntimeHost.
          code: {
            request: (name, payload) => {assertActive(epoch); return perceptionHost().experiences.code.appRequest(name, payload)},
            unregistered: name => perceptionHost().experiences.code.appGone(name),
          },
        },
      })
      try {
        // Restore the persisted model before the registry computes hardware compatibility.
        const settings = await useSettingsStore.getState().loadAllSettings()
        assertActive(epoch)
        if (settings.is_error()) throw settings.error
        await BluetoothSdk.prepareLocalSpeechModels()
        assertActive(epoch)
        sttModelManager.setCurrentLanguage("zh")
        ttsModelManager.setCurrentLanguage("zh")
        await packageManager.recover()
        assertActive(epoch)
        await installBundledLocalMiniapps(epoch)
        assertActive(epoch)
        // These bundled Apps call their backend as soon as they connect. Exchange
        // before the engine hands them auth, so their first request is usable.
        if (currentSession()?.token) {
          await Promise.race([
            Promise.all(["local.aios.insight", "local.aios.notes", "local.aios.lingo"].map((name) => localAppAuth.exchange(name))),
            new Promise<void>((resolve) => BgTimer.setTimeout(resolve, 3_000)),
          ])
        }
        assertActive(epoch)
        x3MiniappDisplay.start()
        localMiniappRuntime.initialize()
        let wasX3 = isX3Selected()
        subscriptions.push(hostPlatform.subscribe(() => {
          const selected = isX3Selected()
          if (selected || wasX3) {
            localMiniappRuntime.refreshCapabilities()
            localMiniappRuntime.forwardEvent("glasses_connection_state", {
              connected: selected && hostPlatform.getSnapshot().connection.state === "connected",
            })
          }
          wasX3 = selected
        }))
        await ensureMiniappEngine().router.recoverNativeOrphans()
        assertActive(epoch)
        localMiniappRuntime.wireStreamingStatusFanout()
        startDeviceEventRouter({deviceServicesOwnedExternally: true, acceptsDeviceEvents: () => isMentraSelected()})
        startPhoneMiniappEvents()
        startPhoneNotificationsSync()
        perceptionHost().start()
        const refresh = () => {
          void useAppStatusStore.getState().refresh().catch(console.error)
        }
        subscriptions.push(appRegistry.subscribe(refresh), miniappRunningRegistry.subscribe(refresh))
        subscriptions.push(
          useGlassesStore.subscribe(
            (s) => s.connection,
            (connection) => {
              if (isX3Selected() || isAiosPaused() || epoch !== lifecycleEpoch) return
              refresh()
              localMiniappRuntime.refreshCapabilities()
              localMiniappRuntime.forwardEvent("glasses_connection_state", {
                connected: connection.state === "connected",
              })
            },
          ),
        )
        const photos = BluetoothSdk.addListener("photo_response", (event) => {
          if (!isMentraSelected()) return
          if (event.state === "error" && event.requestId)
            phonePhotoCoordinator.handlePhotoError(
              event.requestId,
              event.errorCode ?? "GLASSES_ERROR",
              event.errorMessage ?? "Photo failed",
            )
        })
        subscriptions.push(() => photos.remove())
        await useAppStatusStore.getState().refresh()
        assertActive(epoch)
        if (options.restoreTasks !== false) await miniappLauncher.autostartLocalMiniapps()
        assertActive(epoch)
        await startNativeApps(options.restoreTasks !== false)
        assertActive(epoch)
        started = true
        console.info("AIOS_LOCAL_MINIAPPS started")
      } catch (error) {
        await teardown()
        throw error
      }
    })
  return lifecycle
}

async function teardown(): Promise<void> {
  started = false
  await x3MiniappDisplay.stop().catch(error => console.warn("AIOS_X3_DISPLAY_STOP", String(error)))
  for (const remove of subscriptions.splice(0)) remove()
  stopDeviceEventRouter()
  perceptionHost().stop()
  stopPhoneMiniappEvents()
  stopPhoneNotificationsSync()
  // Independent local resources stop together; one failure must not leave the
  // microphone or another app running. No server acknowledgement is awaited.
  const results = await Promise.allSettled([
    perceptionHost().experiences.stop(),
    stopNativeApps(),
    (async () => {
      await stopMiniappEngine()
      localMiniappRuntime.cleanup()
      await localMiniappRuntime.drainTeardowns()
    })(),
    localSttFallbackCoordinator.shutdown(),
    BluetoothSdk.stopLocalLocation(),
    BluetoothSdk.releaseLocalSpeech(),
    localPhotoDelivery.stop(),
  ])
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "AIOS local stop failed")
}

export function stopLocalMiniapps(): Promise<void> {
  // Invalidate startup synchronously; queued cleanup must not let an earlier
  // network/settings wait restart perception or local code after pause.
  lifecycleEpoch++
  started = false
  perceptionHost().stop()
  stopDeviceEventRouter()
  stopPhoneMiniappEvents()
  stopPhoneNotificationsSync()
  const stopping = teardown()
  // Stop local contexts now, even if startup is still waiting on account HTTP.
  // Drain that startup before allowing a later explicit resume.
  lifecycle = Promise.allSettled([lifecycle, stopping]).then(async results => {
    await teardown()
    const failed = results[1]
    if (failed.status === "rejected") throw failed.reason
  })
  // The cleanup queue can reject after its immediate phase was acknowledged.
  void lifecycle.catch(console.error)
  return lifecycle
}

/** Bundled diagnostic uses the same ZIP registry + native JS-context launcher as installed apps. */
export async function installLocalFixture(): Promise<void> {
  await startLocalMiniapps()
  const asset = Asset.fromModule(require("../../assets/aios/local-miniapp-fixture.zip"))
  await asset.downloadAsync()
  if (!asset.localUri) throw new Error("Bundled miniapp is unavailable")
  const result = await appRegistry.installFromLocalZip(asset.localUri)
  if (result.is_error()) throw result.error
  await useAppStatusStore.getState().refresh()
}

export async function launchLocalApp(packageName: string): Promise<void> {
  let stage = "active-check"
  try {
    assertActive()
    const epoch = lifecycleEpoch
    stage = "host-start"
    await startLocalMiniapps()
    assertActive(epoch)
    // The X3-capable bundled release may already be on disk while an older
    // active-version hint remains. Migrate only the known bundled predecessor
    // on explicit X3 launch; retain files/data and leave dev/newer versions alone.
    if (isX3Selected() && packageName === "local.aios.teleprompter" &&
        appRegistry.getInstalledVersions(packageName).includes("1.0.1") &&
        await appRegistry.getActiveVersion(packageName) === "1.0.0") {
      stage = "bundled-x3-upgrade"
      assertActive(epoch)
      if (!isX3Selected()) throw new Error("EXPERIENCE_RUN_EXPIRED")
      await stopLocalApp(packageName)
      assertActive(epoch)
      if (!isX3Selected()) throw new Error("EXPERIENCE_RUN_EXPIRED")
      appRegistry.activateInstalledVersion(packageName, "1.0.1")
      await useAppStatusStore.getState().refresh()
      assertActive(epoch)
    }
    stage = "explicit-grant"
    await perceptionHost().experiences.allowExplicitLaunch(packageName)
    assertActive(epoch)
    const crashes = getMiniappEngine()?.crashController
    if (crashes?.stateFor(packageName)?.kind === "CRASHLOOP_DISABLED") crashes.reset(packageName)
    // X3 connection updates runtime capabilities, while the launch store may
    // still hold its disconnected compatibility verdict. Reproject installed
    // apps once on explicit launch; keep the normal hardware/permission gate.
    if (isX3Selected()) {
      stage = "x3-compatibility-refresh"
      await useAppStatusStore.getState().refresh()
      assertActive(epoch)
      if (!isX3Selected()) throw new Error("EXPERIENCE_RUN_EXPIRED")
    }
    stage = "registry"
    const store = useAppStatusStore.getState()
    let app = store.apps.find((entry) => entry.packageName === packageName)
    if (!app) throw new Error("Application is not installed")
    for (const capability of ["camera", "display"] as const) {
      if (!isX3Selected() || !app.hardwareRequirements?.some(requirement => requirement.type === capability.toUpperCase() && requirement.level === "REQUIRED")) continue
      stage = `${capability}-permission`
      const session = x3Host.controller.identity()
      await ensureX3DevicePermission({
        current: () => !!session && epoch === lifecycleEpoch && !isAiosPaused() &&
          isX3Selected() && x3Host.controller.identity() === session,
        granted: () => hostPermissions.isGranted(`aios.permission.${capability}`),
        confirm: capability === "camera" ? confirmX3CameraAccess : confirmX3DisplayAccess,
        grant: () => hostPermissions.grant([`aios.permission.${capability}`]),
        refresh: async () => {
          await hostPlatform.refresh()
          await useAppStatusStore.getState().refresh()
        },
      }, capability)
      assertActive(epoch)
      app = useAppStatusStore.getState().apps.find(entry => entry.packageName === packageName)
      if (!app) throw new Error("Application is not installed")
    }
    stage = "store-start"
    if (!(await store.start(app))) {
      if (!app.compatibility?.isCompatible) {
        if (isMetaSelected() && useGlassesStore.getState().connection.state !== "connected") {
          throw new Error("眼镜没连到 Meta AI，先在 Meta AI 中连接眼镜")
        }
        throw new Error("当前眼镜不支持这个 App 所需的能力")
      }
      throw new Error("这个 App 暂时没能启动，请稍后重试")
    }
    stage = "connect"
    await localMiniappRuntime.waitForConnect(packageName, 10_000)
    recordSessionSnapshot("start", packageName, localMiniappRuntime.getDiagnosticSnapshot())
  } catch (error) {
    // Bounded structural diagnosis only: never log arbitrary HTTP bodies, tokens,
    // filesystem contents or application text. Preserve the original failure.
    const value = error as {message?: unknown; code?: unknown; status?: unknown}
    const known = new Set(["AIOS_PAUSED", "EXPERIENCE_RUN_EXPIRED", "EXPERIENCE_INSTALLATION_NOT_APPROVED",
      "EXPERIENCE_NOT_ENABLED", "AIOS_TASK_REQUIRES_EXPLICIT_LAUNCH", "PHONE_AUTH_CHANGED",
      "package_disabled", "invalid_registry", "digest_mismatch", "installed_package_corrupt",
      "permission_change_in_progress", "PACKAGE_ID_IN_USE", "REALITY_SOURCE_EXPIRED"])
    const code = typeof value?.message === "string" && known.has(value.message) ? value.message
      : typeof value?.code === "string" && known.has(value.code) ? value.code : "UNCLASSIFIED"
    console.warn("AIOS_MINIAPP_LAUNCH_FAILED", JSON.stringify({stage, code,
      ...(typeof value?.status === "number" && Number.isInteger(value.status) ? {status: value.status} : {})}))
    if (value?.code === "camera_permission_denied") throw new Error("未获得眼镜相机授权，App 未启动。再次打开时可以重新授权。")
    if (value?.code === "display_permission_denied") throw new Error("未获得眼镜显示授权，App 未启动。再次打开时可以重新授权。")
    throw error
  }
}

export async function stopLocalApp(packageName: string): Promise<void> {
  perceptionHost().experiences.revokeExplicitLaunch(packageName)
  await miniappLauncher.stop(packageName)
  await useAppStatusStore.getState().stop(packageName)
  await useAppStatusStore.getState().refresh()
  recordSessionSnapshot("stop", packageName, localMiniappRuntime.getDiagnosticSnapshot())
}

export async function openLocalApp(packageName: string) {
  assertActive()
  if (Platform.OS === "android" && !(await Crust.mentraJsWebViewSupported())) throw new Error("请先更新 Android System WebView，当前版本不支持应用之间的存储隔离。")
  await startLocalMiniapps()
  // App 内权限: what it declares and nobody decided on yet is asked now, in the
  // Hub's centered dialog, so its first request is not refused quietly.
  appPermissionAsker.opened(packageName)
  try {
    const manifest = await currentPermissionManifest(packageName)
    await appPermissionAsker.askBeforeLaunch(packageName, manifest)
  } catch {
    // No readable manifest: the engine refuses what was not granted, as before.
  }
  await launchLocalApp(packageName)
  const bundle = await miniappLauncher.resolveBundle(packageName)
  if (!bundle?.uiUri || !bundle.uiBaseDir) throw new Error("This application has no view")
  return {packageName, uiUri: bundle.uiUri, uiBaseDir: bundle.uiBaseDir}
}

/** Streams that hold the microphone open for an App. */
export const MIC_STREAMS = /^(transcription|translation|audio_chunk|vad|mic_health|aios_perception_chunk:str_audio)/
/** Which of the App's stream subscriptions still hold the microphone; empty once it let go. */
export function micHoldersFor(packageName: string, subscriptionsByStream: Record<string, string[]>): string[] {
  return Object.entries(subscriptionsByStream)
    .filter(([stream, packages]) => MIC_STREAMS.test(stream) && packages.includes(packageName))
    .map(([stream]) => stream)
}

/**
 * 退出 App: leaving the full-screen page stops the App's background context,
 * which drops its subscriptions and lets go of the microphone and
 * transcription. Checked against the runtime's own diagnostic snapshot.
 */
export async function closeLocalApp(packageName: string): Promise<void> {
  appPermissionAsker.closed(packageName)
  await stopLocalApp(packageName)
  const held = micHoldersFor(packageName, localMiniappRuntime.getDiagnosticSnapshot().subscriptionsByStream)
  if (held.length) {
    console.warn("AIOS_APP_EXIT_MIC_STILL_HELD", {packageName, held})
    await localSttFallbackCoordinator.shutdown().catch(() => undefined)
  } else console.info("AIOS_APP_EXIT_MIC_RELEASED", {packageName})
}

export async function uninstallLocalApp(packageName: string): Promise<void> {
  appPermissionAsker.forget(packageName)
  if (packageManager.list().some((p) => p.packageName === packageName)) return packageManager.uninstall(packageName)
  await appPermissions.change(packageName, async () => {
    appPermissions.forget(packageName)
    await stopLocalApp(packageName)
    appDataSessions.revoke(packageName)
    await Crust.mentraJsClearStorage(packageName)
    const result = await appRegistry.uninstall(packageName)
    if (result.is_error()) throw result.error
    await useAppStatusStore.getState().refresh()
  })
}

export function fixtureStorageState(): string {
  return (
    ensureMiniappEngine()
      .router.logRing.snapshot(FIXTURE_PACKAGE)
      .filter((line) => line.includes("AIOS_MINIAPP_FIXTURE"))
      .slice(-1)[0] ?? ""
  )
}

/** Changing consent terminates only this application; its next start gets a fresh permission set. */
export async function setAppPermission(
  name: string,
  version: string,
  permission: AppPermission,
  allowed: boolean,
): Promise<void> {
  await appPermissions.change(name, async () => {
    const manifest = await currentPermissionManifest(name)
    if (manifest.version !== version) throw new Error("permission_version_changed")
    if (allowed) await ensureApplicationSystemPermission(permission)
    // Persist denial before any asynchronous teardown. A cold launch also remains denied.
    if (!allowed) appPermissions.set(name, manifest, permission, false)
    await stopLocalApp(name)
    const current = await currentPermissionManifest(name)
    if (JSON.stringify(current) !== JSON.stringify(manifest)) throw new Error("permission_version_changed")
    if (allowed) appPermissions.set(name, manifest, permission, true)
  })
}

/** Explicit simulator control uses the same focused input dispatcher as device events. */
export function simulateFocusedInput(): boolean {
  if (isAiosPaused()) return false
  if (!localMiniappRuntime.interactionSnapshot().display.owner) return false
  localMiniappRuntime.forwardEvent("button_press", {
    buttonId: "simulator",
    pressType: "short",
    timestamp: Date.now(),
    simulated: true,
  })
  return true
}
