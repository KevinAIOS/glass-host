import {Platform} from "react-native"
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import {runtimeVoice, runtimeWorkbench} from "./runtime-host"
import {getAiosRunState, isAiosPaused, subscribeAiosRunState, acceptAiosRunState} from "./aios-run-state"
import {metaNative} from "./meta-native"

function invoke(work: () => void | Promise<void>): Promise<void> {
  try {return Promise.resolve(work())} catch (error) {return Promise.reject(error)}
}

type HostLifecycle = {stop(): Promise<void>; start(restoreTasks: boolean): Promise<void>}
/** One process host registers existing services. Stop begins synchronously, never behind startup/network. */
export function attachAiosRuntimeControl(host: HostLifecycle) {
  let generation = -2
  let disposed = false
  let stopping: Promise<void> = Promise.resolve()
  const apply = () => {
    const state = getAiosRunState()
    if (disposed || generation === state.generation) return
    generation = state.generation
    const current = () => !disposed && generation === state.generation && getAiosRunState().generation === state.generation
    if (state.paused) {
      // Set every admission gate before any asynchronous completion.
      const requests = [invoke(() => runtimeWorkbench.setSuspended(true)), invoke(() => runtimeVoice.setSuspended(true)), invoke(() => host.stop())]
      if (state.generation >= 0) requests.push(invoke(() => BluetoothSdk.awaitAiosNativePause(state.generation)))
      const camera = metaNative
      if (camera) requests.push(invoke(() => camera.suspendForAiosPause()))
      let timer: ReturnType<typeof BgTimer.setTimeout> | undefined
      const complete = Promise.allSettled(requests).then(results => {
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
        if (failed) throw failed.reason
      })
      stopping = complete
      void Promise.race([complete, new Promise<never>((_, reject) => {
        timer = BgTimer.setTimeout(() => reject(new Error("本地停止尚未确认")), 8_000)
      })]).then(() => {
        if (current() && state.generation >= 0) BluetoothSdk.completeAiosPause(state.generation, null)
      }, error => {
        if (current() && state.generation >= 0) BluetoothSdk.completeAiosPause(state.generation, String(error))
      }).finally(() => {if (timer !== undefined) BgTimer.clearTimeout(timer)})
    } else {
      void stopping.then(async () => {
        if (!current() || isAiosPaused()) return
        runtimeWorkbench.setSuspended(false)
        await runtimeVoice.setSuspended(false)
        if (!current() || isAiosPaused()) return
        // Conversation transport must not wait for miniapp/history startup.
        await Promise.all([host.start(!state.hasPaused), runtimeWorkbench.restore()])
      }).catch(error => {
        if (!current()) return
        runtimeWorkbench.reportError(error)
        // A failed stop/start must not produce a partially running "resumed" state.
        if (Platform.OS === "android") setAiosPaused(true)
      })
    }
  }
  const remove = subscribeAiosRunState(apply)
  apply()
  return () => {disposed = true; remove(); void invoke(() => host.stop()).catch(() => undefined); runtimeWorkbench.shutdown(); void invoke(() => runtimeVoice.stop()).catch(() => undefined)}
}

/** Called only by explicit UI action; ordinary foreground/connection changes never call this. */
export function setAiosPaused(paused: boolean) {
  BluetoothSdk.setAiosPaused(paused)
  acceptAiosRunState(BluetoothSdk.getAiosRuntimeState())
}
