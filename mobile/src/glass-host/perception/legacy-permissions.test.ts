import {describe, test, expect} from "bun:test"
import {legacyAuthorization} from "./legacy-permissions"
import {legacyRequestPermissions, legacyResultPermissions, legacyStreamPermissions} from "../../../modules/engine/src/services/LegacySensorPermissions"
const request = {phase: "request" as const, operation: "miniapp_photo", useId: "photo-1"}
describe("legacy Experience sensor permissions", () => {
  test("ordinary Apps and unrelated permissions preserve the original path", () => {
    let calls = 0
    const hook = legacyAuthorization({declared: owner => owner === "experience", sensorUse: async () => {calls++; return true}})
    expect(hook("app", ["CAMERA"], request)).toBeUndefined()
    expect(hook("experience", ["CALENDAR", "PHONE_STATE"], request)).toBeUndefined()
    expect(calls).toBe(0)
  })
  test("a declared but unmapped/stopped Experience cannot fall back to its manifest", async () => {
    for (const value of [false, undefined]) {
      const hook = legacyAuthorization({declared: () => true, sensorUse: async () => value})
      expect(await hook("exp", ["CAMERA"], request)).toBe(false)
    }
    const hook = legacyAuthorization({declared: () => true, sensorUse: async () => {throw Error("lease expired")}})
    await expect(hook("exp", ["CAMERA"], request)).rejects.toThrow("lease expired")
  })
  test("maps only existing camera/microphone/location and deduplicates background location", async () => {
    const calls: string[] = []
    const hook = legacyAuthorization({declared: () => true, sensorUse: async (_, p) => {calls.push(p); return true}})
    expect(await hook("exp", ["CAMERA", "MICROPHONE", "LOCATION", "BACKGROUND_LOCATION", "CALENDAR"], request)).toBe(true)
    expect(calls.sort()).toEqual(["aios.permission.camera", "aios.permission.location", "aios.permission.microphone"])
  })
  test("opaque native outbound media is denied only for code Experiences", async () => {
    const hook = legacyAuthorization({declared: owner => owner === "exp", sensorUse: async () => true})
    for (const operation of ["miniapp_stream_start", "miniapp_managed_stream_start", "miniapp_meeting_join", "miniapp_meeting_set_muted", "miniapp_meeting_update_video_source", "miniapp_video_recording_stop"]) {
      await expect(hook("exp", ["CAMERA"], {...request, operation})).rejects.toThrow("session.perception")
      expect(hook("ordinary", ["CAMERA"], {...request, operation})).toBeUndefined()
    }
  })
  test("cleanup is allowed before result authorization; local photo ignores app webhook parameters", () => {
    expect(legacyRequestPermissions({type: "miniapp_video_recording_stop"})).toEqual([])
    expect(legacyResultPermissions({type: "miniapp_video_recording_stop"})).toEqual(["CAMERA", "MICROPHONE"])
    expect(legacyRequestPermissions({type: "miniapp_video_recording_stop", uploadUrl: "https://external"})).toEqual(["CAMERA", "MICROPHONE"])
    expect(legacyRequestPermissions({type: "miniapp_stream_stop"})).toEqual([])
    expect(legacyRequestPermissions({type: "miniapp_meeting_leave"})).toEqual([])
    expect(legacyRequestPermissions({type: "miniapp_navigation_stop"})).toEqual([])
    expect(legacyRequestPermissions({type: "miniapp_photo", uploadUrl: "ignored", webhookUrl: "ignored"})).toEqual(["CAMERA"])
    expect(legacyRequestPermissions({type: "aios_perception_stream_start"})).toEqual([])
    expect(legacyStreamPermissions("aios_perception_chunk:str_audio_1")).toEqual([])
  })
})

test('perception feed subscription avoids duplicate legacy authorization while mixed legacy streams retain it',()=>{
 const chunks=['aios_code_event','aios_perception_chunk:str_video_1',{stream:'aios_perception_chunk:str_audio_2'}]
 expect(legacyRequestPermissions({type:'miniapp_subscribe',subscriptions:chunks})).toEqual([])
 expect(legacyRequestPermissions({type:'miniapp_subscribe',streams:[...chunks,'audio_chunk','photo_taken',{stream:'location_update'}]})).toEqual(['MICROPHONE','CAMERA','LOCATION'])
 expect(legacyRequestPermissions({type:'miniapp_subscribe',subscriptions:['photo_taken']})).toEqual(['CAMERA'])
 expect(legacyRequestPermissions({type:'miniapp_subscribe',subscriptions:['audio_chunk']})).toEqual(['MICROPHONE'])
 expect(legacyRequestPermissions({type:'miniapp_subscribe',subscriptions:['location_update']})).toEqual(['LOCATION'])
})
