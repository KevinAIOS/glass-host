import {getConfigValues} from "../../modules/engine/src/runtime/bootstrap"
import {useGlassesStore} from "../../modules/engine/src/stores/glasses"
import {checkCurrentGlassesForUpdate} from "../../modules/engine/src/services/OtaUpdateCheckService"
import {otaInstallCoordinator} from "../../modules/engine/src/services/OtaInstallCoordinator"
import {hostPermissions, hostPlatform} from "./platform"
import {OtaHostController} from "./ota-controller"

export const hostOta = new OtaHostController({
  // No verified spare K900 or downgrade procedure is provisioned in this build.
  // Meta firmware remains companion-owned and never reaches this installer.
  recoveryEvidence: () => null,
  configured: () => Boolean(getConfigValues().ota?.manifestUrl),
  device: () => {
    const state = hostPlatform.getSnapshot()
    const native = useGlassesStore.getState()
    return {
      id: state.device?.id ?? null,
      connected: state.connection.state === "connected",
      supported: state.device?.profile === "aios.device.camera-audio-reference",
      build: native.buildNumber,
      battery: native.batteryLevel,
      permitted: ["aios.permission.update", "aios.permission.network"].every((id) =>
        hostPermissions.snapshot().some((p) => p.id === id && p.state === "granted"),
      ),
    }
  },
  check: () => checkCurrentGlassesForUpdate(),
  prepare: (result) => otaInstallCoordinator.prepare(result),
  attach: () => otaInstallCoordinator.attach(),
  detach: () => otaInstallCoordinator.detach(),
  retry: () => otaInstallCoordinator.retry(),
  finish: () => otaInstallCoordinator.finish(),
  cancelPreparation: () => otaInstallCoordinator.cancelPreparation(),
  snapshot: () => otaInstallCoordinator.snapshot(),
  subscribe: (fn) => otaInstallCoordinator.onSnapshot(fn),
})
