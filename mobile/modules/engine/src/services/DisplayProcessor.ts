import {DisplayProcessor as Core, type DisplayProcessorOptions} from "./DisplayProcessorCore"
import {useGlassesStore} from "../stores/glasses"
import {useSettingsStore} from "../stores/settings"
import {getConfigValues} from "../runtime/bootstrap"
import {ISLAND_SETTINGS_KEYS} from "../runtime/config"
export * from "./DisplayProcessorCore"
export class DisplayProcessor extends Core {
  private static instance: DisplayProcessor | null = null
  private constructor(options: DisplayProcessorOptions = {}) {
    super(options, {
      profile: () => getConfigValues().deviceDisplayProfile?.(),
      model: () => useSettingsStore.getState().getSetting(ISLAND_SETTINGS_KEYS.defaultWearable) as string | undefined,
      status: () => useGlassesStore.getState(),
      subscribe: (fn) =>
        useGlassesStore.subscribe(
          (s) => s.deviceModel,
          (model) => fn(model ?? undefined),
        ),
    })
  }
  static getInstance(options?: DisplayProcessorOptions): DisplayProcessor {
    return (this.instance ??= new DisplayProcessor(options))
  }
  static resetInstance(): void {
    this.instance?.detachFromRuntime()
    this.instance = null
  }
}
export const displayProcessor = DisplayProcessor.getInstance()
export default displayProcessor
