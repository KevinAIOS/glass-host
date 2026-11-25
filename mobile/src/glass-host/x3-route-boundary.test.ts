import {URL} from "node:url"
import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import ts from "typescript"

function source(relative: string, bindings: Record<string, unknown>, returned: string) {
  const parsed = ts.createSourceFile(relative, readFileSync(new URL(relative, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true)
  const body = parsed.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isExportDeclaration(node))
    .map(node => node.getText(parsed)).join("\n")
  const code = ts.transpileModule(body, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext}})
    .outputText.replace(/^export /gm, "")
  return new Function(...Object.keys(bindings), code + `;return ${returned}`)(...Object.values(bindings))
}
test("X3 capture, warmup, video and stream cannot reach the Mentra base coordinator", async () => {
  const calls: string[] = []
  class Base {
    async takePhoto() {calls.push("photo")}
    async warmUpCamera() {calls.push("warmup")}
    async startRecordingWithStatus() {calls.push("video")}
    async startUnmanaged() {calls.push("stream")}
  }
  let x3 = true
  const bindings = {PhonePhotoCoordinator: Base, PhoneVideoCoordinator: Base, PhoneStreamCoordinator: Base,
    isMetaSelected: () => false, isX3Selected: () => x3}
  const Photo = source("./routed-photo-coordinator.ts", bindings, "RoutedPhotoCoordinator")
  const {RoutedVideoCoordinator: Video, RoutedStreamCoordinator: Stream} = source("./routed-media-coordinators.ts", bindings,
    "({RoutedVideoCoordinator, RoutedStreamCoordinator})")
  const photo = new Photo(), video = new Video(), stream = new Stream()
  await expect(photo.takePhoto("owner", {})).rejects.toThrow("X3_PHOTO_NOT_CONNECTED")
  await expect(photo.takePerceptionFrame("owner", "request")).rejects.toThrow("X3_PHOTO_NOT_CONNECTED")
  await expect(photo.warmUpCamera("owner", {})).rejects.toThrow("X3_WARMUP_UNSUPPORTED")
  await expect(video.startRecordingWithStatus("owner", {})).rejects.toThrow("UNSUPPORTED_OPERATION")
  await expect(stream.startUnmanaged("owner", {})).rejects.toThrow("UNSUPPORTED_OPERATION")
  expect(calls).toEqual([])
  x3 = false
  await photo.takePhoto("owner", {}); await photo.warmUpCamera("owner", {})
  await video.startRecordingWithStatus("owner", {}); await stream.startUnmanaged("owner", {})
  expect(calls).toEqual(["photo", "warmup", "video", "stream"])
})
test("route storage preserves legacy selection and never converts stored X3 to Mentra", () => {
  let saved: string | undefined
  const audio: boolean[] = []
  const route = source("./device-route.ts", {
    createMMKV: () => ({getString: () => saved, set: (_key: string, value: string) => {saved = value}}),
    BluetoothSdk: {setSelectedBluetoothAudio: (enabled: boolean) => audio.push(enabled)},
  }, "({deviceRoutingStorage,getDeviceRoute,isX3Selected,subscribeDeviceRoute})")
  expect(route.deviceRoutingStorage.load()).toBe("mentra")
  let changes = 0; const unsubscribe = route.subscribeDeviceRoute(() => changes++)
  route.deviceRoutingStorage.save("meta"); expect(route.deviceRoutingStorage.load()).toBe("meta")
  route.deviceRoutingStorage.save("mentra"); expect(audio).toEqual([true, false]); expect(changes).toBe(2)
  unsubscribe(); saved = "x3"
  expect(route.isX3Selected()).toBe(true)
  expect(route.deviceRoutingStorage.load()).toBe("x3")
  saved = "corrupt"; expect(() => route.getDeviceRoute()).toThrow("INVALID_DEVICE_ROUTE")
})
