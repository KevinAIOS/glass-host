import {inspectMetaFirmware} from "../../../../aios/adapters/meta/firmware-policy"
import type {MetaState} from "../../../../aios/adapters/meta/host-port"
import {META_FIRMWARE_HINT, firmwareMode, metaFirmwareView} from "./firmware"

const meta = (patch: Partial<MetaState["devices"][number]> = {}, state: Partial<MetaState> = {}): MetaState => ({
  registered: true,
  sdkVersion: "1.0.0",
  selected: "g1",
  cameraPermission: true,
  devices: [{id: "g1", name: "Ray-Ban Meta", available: true, firmware: "18.3.1", compatibility: "COMPATIBLE", ...patch}],
  ...state,
})

test("the page mode follows the adapter: nothing without glasses, display-only for Meta, the OTA flow otherwise", () => {
  expect(firmwareMode(undefined, false)).toBe("none")
  expect(firmwareMode("aios.device.meta-rayban", false)).toBe("none")
  expect(firmwareMode("aios.device.meta-rayban", true)).toBe("meta")
  expect(firmwareMode("aios.device.camera-audio-reference", true)).toBe("managed")
  expect(firmwareMode(undefined, true)).toBe("managed")
})

test("a compatible Meta device shows its version, the SDK and the Meta AI hint, with no warning", () => {
  const view = metaFirmwareView(inspectMetaFirmware(meta(), "g1", null, 1000))
  expect(view).toMatchObject({name: "Ray-Ban Meta", version: "现在是 18.3.1", sdk: "1.0.0", compatibility: "与 AIOS 兼容", warn: false, notes: []})
  expect(view.hint).toBe(META_FIRMWARE_HINT)
  expect(view.hint).toContain("Meta AI")
  expect(view.hint).not.toContain("Mentra")
})

test("missing, offline, incompatible and changed firmware each get their own line", () => {
  expect(metaFirmwareView(inspectMetaFirmware(meta({firmware: " "}), "g1", null, 1000))).toMatchObject({
    version: "眼镜没报版本",
    compatibility: "眼镜没报固件版本",
    warn: false,
  })
  const offline = metaFirmwareView(inspectMetaFirmware(meta({available: false}), "g1", null, 1000))
  expect(offline.notes).toEqual(["眼镜现在没连上，显示的是上次记住的版本。"])
  const rejected = metaFirmwareView(inspectMetaFirmware(meta({compatibility: "DEVICE_UPDATE_REQUIRED"}), "g1", null, 1000))
  expect(rejected).toMatchObject({warn: true, compatibility: "眼镜需要更新，拍照已停用"})
  const saved = JSON.stringify({deviceId: "g1", firmware: "18.2.0", sdkVersion: "1.0.0", observedAt: 500})
  const changed = metaFirmwareView(inspectMetaFirmware(meta(), "g1", saved, 1000))
  expect(changed.notes).toEqual(["固件从 18.2.0 变成了 18.3.1，连接、拍照和录音要重新检查一遍。"])
})
