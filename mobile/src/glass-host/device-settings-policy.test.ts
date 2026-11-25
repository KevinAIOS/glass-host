import {expect, test} from "bun:test"
import {deviceSettingPatch, filterDeviceSettings} from "./device-settings-policy"

test("persists acknowledged camera values and recording preferences", () => {
  expect(deviceSettingPatch("setCameraFov", [{fov: 100}], {fov: 102, roiPosition: "bottom"})).toEqual({
    camera_fov: {fov: 102, roi_position: 1},
  })
  expect(deviceSettingPatch("setVideoRecordingDefaults", [1280, 720, 30], {})).toEqual({
    button_video_settings: {width: 1280, height: 720, fps: 30},
  })
  expect(deviceSettingPatch("setPreferredMic", ["phone"], undefined)).toEqual({preferred_mic: "phone"})
})
test("does not persist active capture, streaming, IMU or pairing as preferences", () => {
  for (const method of ["setMicState", "startStream", "requestPhoto", "setImuEnabled", "connect"] as const)
    expect(deviceSettingPatch(method, [true], {})).toEqual({})
})
test("replay is limited to approved device preferences", () => {
  expect(
    filterDeviceSettings(
      {
        preferred_mic: "phone",
        core_token: "not-a-real-token",
        auth_email: "",
        default_wearable: "other",
        should_send_pcm: true,
      },
      ["preferred_mic"],
    ),
  ).toEqual({preferred_mic: "phone"})
})
