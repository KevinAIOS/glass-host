import {outputDeviceDisplay, clearDeviceDisplay} from "./DeviceDisplayOutput"
import displayProcessor from "./DisplayProcessor"
import sceneRenderer from "./SceneRenderer"
import {useDisplayStore} from "../stores/display"
import {useGlassesStore} from "../stores/glasses"
/** Uses the original scene/degrade/render path for Host-owned display content. */
export const nativeDeviceDisplay = {
  async present(text: string): Promise<void> {
    displayProcessor.setDeviceModel(useGlassesStore.getState().deviceModel)
    const caps = sceneRenderer.currentCapabilities()
    if (!caps) throw {code: "unsupported_device"}
    const layout = {layoutType: "text_wall", text}
    const elements = sceneRenderer.convertLegacyLayout(layout, caps)
    if (elements) {
      const result = sceneRenderer.emitScene("aios.glass.platform", "main", elements)
      if (result.kind === "scene") {
        await sceneRenderer.flush()
        return
      }
    }
    const processed = displayProcessor.processDisplayEvent({view: "main", layout: {layoutType: "text_wall", text}})
    await outputDeviceDisplay(processed)
    useDisplayStore.getState().setDisplayEvent(processed)
  },
  async clear(): Promise<void> {
    await clearDeviceDisplay()
    sceneRenderer.markViewStale("main")
    useDisplayStore.getState().setDisplayEvent({view: "main", layout: {layoutType: "clear_view"}})
  },
  stop(): void {
    sceneRenderer.clearApp("aios.glass.platform")
    displayProcessor.detachFromRuntime()
  },
}
