import {
  startGlassesSettingsSync,
  stopGlassesSettingsSync,
  pushDeviceSettingsOnConnect,
} from "../../modules/engine/src/services/GlassesSettingsSync"
import {glassesSettings} from "../../modules/engine/src/facades/glassesSettings"
import {useSettingsStore, SETTINGS} from "../../modules/engine/src/stores/settings"
import {BgTimer} from "../../modules/engine/src/utils/timers"
import type {DeviceServices} from "../../modules/engine/src/device"
import {deviceSettingPatch, filterDeviceSettings} from "./device-settings-policy"
import {micStateCoordinator} from "./device-resources"

// The inherited descriptor list defines preferences. Never seed auth, pairing,
// live app content, speech fallback flags or running microphone subscriptions.
const allowed = glassesSettings.available().filter((key) => SETTINGS[key].persist)
let revision = 0
export const deviceSettings: NonNullable<DeviceServices["settings"]> = {
  async start() {
    const current = ++revision
    const loaded = await useSettingsStore.getState().loadAllSettings()
    if (loaded.is_error()) throw loaded.error
    if (revision !== current) throw new Error("Settings start cancelled")
    startGlassesSettingsSync({
      timers: BgTimer,
      filter: (settings) => filterDeviceSettings(settings, allowed),
      applyRuntimeOverrides: (settings) => micStateCoordinator.applyRuntimeOverrides(settings),
    })
    try {
      await pushDeviceSettingsOnConnect(true)
      if (revision !== current) throw new Error("Settings start cancelled")
    } catch (error) {
      await stopGlassesSettingsSync()
      throw error
    }
  },
  async stop() {
    revision++
    await stopGlassesSettingsSync()
  },
  async save(method, args, result) {
    for (const [key, value] of Object.entries(deviceSettingPatch(method, args, result))) {
      const saved = await useSettingsStore.getState().setSetting(key, value, false)
      if (saved.is_error()) throw saved.error
    }
  },
}
