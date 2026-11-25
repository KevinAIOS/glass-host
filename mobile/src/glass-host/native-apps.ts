import {isAiosPaused} from "./aios-run-state"
import {requireNativeModule} from "expo-modules-core"
import {ensureApplicationSystemPermission} from "./application-system-permission"
import {File, Paths} from "expo-file-system"
import {NativeAppEngine, NativeLifecycle, NativeAppBinding} from "./NativeAppEngine"
import runtime from "../../modules/engine/src/services/LocalMiniappRuntime"
import display from "../../modules/engine/src/services/LocalDisplayManager"
import sceneRenderer from "../../modules/engine/src/services/SceneRenderer"
import {useDisplayStore} from "../../modules/engine/src/stores/display"

export interface NativeAppRow {
  packageName: string
  label: string
  certificate: string
  version: string
  uid: number
  protocol: number
  enabled: boolean
  state: string
  sessionId: string
  permissions: string[]
  granted: string[]
  pending: number
}
interface Binding extends NativeAppBinding {
  addListener(name: string, callback: (event: NativeLifecycle) => void): {remove(): void}
  nativeAppsInitialize(): Promise<void>
  nativeAppsRecover(): Promise<void>
  nativeAppsShutdown(): Promise<void>
  nativeAppsList(): Promise<NativeAppRow[]>
  nativeAppEnable(name: string, certificate: string): Promise<void>
  nativeAppStart(name: string): Promise<void>
  nativeAppStop(name: string, disabled: boolean): Promise<void>
  nativeAppSetPermission(name: string, permission: string, allowed: boolean): Promise<void>
  nativeAppPermissions(name: string): string[]
}
export const nativeApps = requireNativeModule<Binding>("Crust")
export async function setNativeAppPermission(name: string, permission: string, allowed: boolean) {
  if (allowed) await ensureApplicationSystemPermission(permission)
  await nativeApps.nativeAppSetPermission(name, permission, allowed)
}
let rows: NativeAppRow[] = []
let error = ""
let snapshot = {rows, error}
const listeners = new Set<() => void>()
function notify() {
  snapshot = {rows, error}
  for (const listener of listeners) listener()
}
export const nativeAppStore = {
  subscribe: (fn: () => void) => {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  },
  getSnapshot: () => snapshot,
}
let refreshChain = Promise.resolve()
export function refreshNativeApps(): Promise<void> {
  refreshChain = refreshChain
    .catch(() => {})
    .then(async () => {
      rows = await nativeApps.nativeAppsList()
      notify()
      try {
        new File(Paths.cache, "aios-native-state.json").write(
          JSON.stringify({
            recordedAt: Date.now(),
            rows,
            resources: runtime.getDiagnosticSnapshot(),
            interaction: runtime.interactionSnapshot(),
            display: useDisplayStore.getState().currentEvent,
          }),
        )
      } catch (e) {
        console.warn("Native diagnostics unavailable", e)
      }
    })
  return refreshChain
}
export const nativeAppEngine = new NativeAppEngine(
  runtime,
  nativeApps,
  {
    present: async (name, text) => {
      const result = await new Promise<unknown>((resolve) =>
        display.request(name, {view: "main", layout: {layoutType: "text_wall", text}}, resolve),
      )
      await sceneRenderer.flush()
      return result
    },
    clear: (name) => display.onUnmount(name),
    release: async (name) => {
      // Native apps have no Miniapp store reconciler to release their foreground slot.
      if (display.getDiagnosticSnapshot().coreAppPackageName === name) display.onCoreAppChange(null)
      display.onUnmount(name)
      await sceneRenderer.flush()
    },
  },
  () => {
    void refreshNativeApps().catch(console.error)
  },
)
let subscription: {remove(): void} | null = null
let unsubscribeDisplay: (() => void) | null = null
let lifecycleEpoch = 0
export async function startNativeApps(restoreTasks = true) {
  if (isAiosPaused()) throw new Error("AIOS 已暂停，请先恢复 AIOS。")
  if (subscription) return
  const epoch = ++lifecycleEpoch
  const live = () => !isAiosPaused() && epoch === lifecycleEpoch
  subscription = nativeApps.addListener("aios_native_app", (event) => {
    if (!live()) return
    if (event.kind === "changed") {
      void refreshNativeApps().catch(console.error)
      return
    }
    void nativeAppEngine.accept(event).catch((e) => {
      error = String(e)
      notify()
    })
  })
  unsubscribeDisplay = useDisplayStore.subscribe(() => {
    void refreshNativeApps().catch(console.error)
  })
  await nativeApps.nativeAppsInitialize()
  if (!live()) {await nativeApps.nativeAppsShutdown(); return}
  await refreshNativeApps()
  if (!live()) return
  if (restoreTasks) await nativeApps.nativeAppsRecover()
  if (!live()) await nativeApps.nativeAppsShutdown()
}
export async function stopNativeApps() {
  lifecycleEpoch++
  subscription?.remove()
  subscription = null
  unsubscribeDisplay?.()
  unsubscribeDisplay = null
  const results = await Promise.allSettled([nativeAppEngine.shutdown(), nativeApps.nativeAppsShutdown()])
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
  if (failure) throw failure.reason
}
export function nativeGranted(name: string): string[] | null {
  return nativeAppEngine.owns(name) ? nativeApps.nativeAppPermissions(name) : null
}
export async function nativeAction(action: () => Promise<void>) {
  error = ""
  notify()
  try {
    if (isAiosPaused()) throw new Error("AIOS 已暂停，请先恢复 AIOS。")
    await action()
    await refreshNativeApps()
  } catch (e) {
    error = String(e)
    notify()
    throw e
  }
}
