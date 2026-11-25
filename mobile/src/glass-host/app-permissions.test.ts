import {describe, expect, test} from "bun:test"
import {AppPermissions} from "./app-permissions"
import {requestPermissions, streamPermissions} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {MiniappRequestType as Request} from "../../modules/miniapp/src/protocol"

const manifest = {version: "1.0.0", permissions: [{type: "MICROPHONE"}, {type: "CAMERA"}]}
function fixture() {
  let state: unknown
  const io = {
    read: () => state,
    write: (value: unknown) => {
      state = structuredClone(value)
    },
  }
  return {io, permissions: new AppPermissions(io)}
}
describe("independent app consent", () => {
  test("declarations do not grant access; three apps and cold boot preserve separate decisions", () => {
    const {io, permissions} = fixture()
    for (const name of ["a", "b", "c"]) expect(permissions.granted(name, manifest)).toEqual([])
    permissions.set("a", manifest, "MICROPHONE", true)
    permissions.set("b", manifest, "CAMERA", true)
    const reboot = new AppPermissions(io)
    expect(reboot.granted("a", manifest)).toEqual(["MICROPHONE"])
    expect(reboot.granted("b", manifest)).toEqual(["CAMERA"])
    expect(reboot.granted("c", manifest)).toEqual([])
    reboot.set("a", manifest, "MICROPHONE", false)
    expect(reboot.granted("a", manifest)).toEqual([])
    expect(reboot.granted("b", manifest)).toEqual(["CAMERA"])
  })
  test("new versions and changed declarations cannot inherit consent", () => {
    const {permissions} = fixture()
    permissions.set("a", manifest, "MICROPHONE", true)
    expect(permissions.granted("a", {...manifest, version: "2.0.0"})).toEqual([])
    expect(permissions.granted("a", {...manifest, permissions: [...manifest.permissions, {type: "LOCATION"}]})).toEqual(
      [],
    )
    expect(() => permissions.set("a", manifest, "LOCATION", true)).toThrow("permission_not_declared")
    expect(permissions.granted("a")).toEqual([])
  })
  test("uninstall clears consent before a same-name same-version replacement", () => {
    const {permissions} = fixture()
    permissions.set("a", manifest, "MICROPHONE", true)
    permissions.forget("a")
    expect(permissions.granted("a", manifest)).toEqual([])
  })
  test("corrupt persistent state fails closed and is not silently overwritten", () => {
    const {io, permissions} = fixture()
    io.write({schema: 1, apps: [{packageName: "a", version: "1.0.0", declared: ["MICROPHONE"], granted: ["SYSTEM"]}]})
    expect(permissions.granted("a", manifest)).toEqual([])
    expect(() => permissions.set("a", manifest, "MICROPHONE", true)).toThrow("invalid_permission_store")
  })
  test("subscription aliases, variants and wildcard cannot bypass sensitive stream consent", () => {
    for (const field of ["streams", "subscriptions"]) {
      expect(
        requestPermissions({
          type: Request.SUBSCRIBE,
          [field]: ["audio_chunk", {stream: "location_stream"}, "phone_notification"],
        }),
      ).toEqual(["MICROPHONE", "LOCATION", "READ_NOTIFICATIONS"])
    }
    expect(streamPermissions("transcription:zh-CN")).toEqual(["MICROPHONE"])
    expect(streamPermissions("*")).toContain("CAMERA")
    expect(streamPermissions("button_press")).toEqual([])
  })
  test("camera streams require mic consent unless audio capture is explicitly disabled", () => {
    for (const type of [Request.STREAM_START, Request.MANAGED_STREAM_START]) {
      expect(requestPermissions({type})).toEqual(["CAMERA", "MICROPHONE"])
      expect(requestPermissions({type, captureAudio: false})).toEqual(["CAMERA"])
    }
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_PROGRAM_REPORT, stream_id: "str_video_1", report: {ref: "opaque", state: "match"}})).toEqual(["CAMERA"])
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_PROGRAM_REPORT})).toEqual(["CAMERA"])
    expect(requestPermissions({type: Request.SCAN_QR})).toEqual(["CAMERA"])
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_STREAM_START, request: {source: "video"}})).toEqual(["CAMERA"])
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_STREAM_START, request: {source: "audio"}})).toEqual(["MICROPHONE"])
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_STREAM_START})).toEqual(["CAMERA", "MICROPHONE"])
    expect(requestPermissions({type: Request.AIOS_PERCEPTION_READ_SIGNAL, signal: "place.category"})).toEqual([])
    expect(streamPermissions("aios_perception_chunk:str_video_1")).toEqual(["CAMERA"])
    expect(streamPermissions("aios_perception_chunk:str_audio_1")).toEqual(["MICROPHONE"])
    expect(streamPermissions("aios_perception_event")).toEqual([])
    expect(requestPermissions({type: Request.STREAM_STOP})).toEqual([])
  })
  test("concurrent uninstall cannot race a consent write; other apps remain usable", async () => {
    const {permissions} = fixture()
    let finish!: () => void
    const pending = permissions.change("a", async () => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      permissions.set("a", manifest, "MICROPHONE", true)
    })
    expect(permissions.isChanging("a")).toBe(true)
    await expect(permissions.change("a", async () => permissions.forget("a"))).rejects.toThrow(
      "permission_change_in_progress",
    )
    await permissions.change("b", async () => permissions.set("b", manifest, "CAMERA", true))
    expect(permissions.granted("b", manifest)).toEqual(["CAMERA"])
    finish()
    await pending
    await permissions.change("a", async () => permissions.forget("a"))
    expect(permissions.granted("a", manifest)).toEqual([])
    expect(permissions.isChanging("a")).toBe(false)
  })
  test("a failed mutation releases only its own app lock", async () => {
    const {permissions} = fixture()
    await expect(
      permissions.change("a", async () => {
        throw new Error("stop failed")
      }),
    ).rejects.toThrow("stop failed")
    expect(permissions.isChanging("a")).toBe(false)
    await permissions.change("a", async () => permissions.set("a", manifest, "CAMERA", true))
    expect(permissions.granted("a", manifest)).toEqual(["CAMERA"])
  })
})
