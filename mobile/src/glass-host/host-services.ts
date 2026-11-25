import {getLocales} from "expo-localization"
import {attachAiosRuntimeControl} from "./aios-runtime-control"
import {isAiosPaused} from "./aios-run-state"
import {GlassHostController} from "./controller"
import {en, zh} from "./copy"
import {restoreSession} from "./data/account"
import {startMediaDelivery} from "./media-native"
import {startLocalMiniapps, stopLocalMiniapps} from "./miniapps"
import {hostOta} from "./ota-host"
import {hostPlatform, refreshDeviceAccess} from "./platform"
import {RuntimeDeviceBridge} from "./runtime-device-bridge"
import {runtimeWorkbench, runtimeVoice} from "./runtime-host"

export const controller = new GlassHostController(hostPlatform, getLocales()[0]?.languageCode === "zh" ? zh : en)

/** Existing lifecycle, shared by the Android service and the visible host. */
export function attachHostServices() {
  restoreSession()
  const bridge = new RuntimeDeviceBridge(runtimeWorkbench, runtimeVoice)
  let lifetime = 0
  let mediaStop: (() => void) | undefined
  let bridgeStop: (() => void) | undefined
  return attachAiosRuntimeControl({
    async stop() {
      lifetime++
      bridge.setSuspended(true)
      bridgeStop?.(); bridgeStop = undefined
      mediaStop?.(); mediaStop = undefined
      controller.stop()
      // Independent local stops start together; no network acknowledgement gates pause.
      const results = await Promise.allSettled([stopLocalMiniapps(), hostOta.shutdown()])
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
      if (failed) throw failed.reason
    },
    async start(restoreTasks) {
      const epoch = ++lifetime
      const live = () => epoch === lifetime && !isAiosPaused()
      const stage = async (name: string, work: () => Promise<unknown>) => {
        const started = performance.now()
        console.info("AIOS_HOST_RESUME", {epoch, stage: name, phase: "started", monotonicMs: started})
        try {
          await work()
          console.info("AIOS_HOST_RESUME", {epoch, stage: name, phase: "completed", elapsedMs: performance.now() - started, current: live()})
        } catch (error) {
          console.info("AIOS_HOST_RESUME", {epoch, stage: name, phase: "failed", elapsedMs: performance.now() - started, current: live()})
          throw error
        }
      }
      await stage("permissions", refreshDeviceAccess)
      if (!live()) return
      await stage("device", () => controller.start())
      if (!live()) return
      bridge.setSuspended(false)
      bridgeStop = bridge.start()
      mediaStop = startMediaDelivery()
      await stage("local_services", () => startLocalMiniapps({restoreTasks}))
    },
  })
}

let processStarted = false
/** Android owns this for the JS process lifetime; UI unmount is not a pause. */
export function ensureHostServices() {
  if (processStarted) return
  processStarted = true
  try {
    attachHostServices()
    console.info("AIOS_HOST_PROCESS_ATTACHED", {monotonicMs: performance.now()})
  } catch (error) {
    processStarted = false
    throw error
  }
}
