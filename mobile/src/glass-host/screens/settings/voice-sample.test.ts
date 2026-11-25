import {glassesSamplePlayer, playSampleOnGlasses, SAMPLE_BUSY, SAMPLE_FAILED, SAMPLE_UNAVAILABLE, type GlassesSampleResult} from "./voice-sample"

const credentials = {baseUrl: "https://gateway.test", token: "device-token"}
const player = (answer: () => Promise<GlassesSampleResult>) => {
  const calls: string[][] = []
  return {calls, stop: () => undefined, play: (url: string, token: string, voice: string) => {calls.push([url, token, voice]); return answer()}}
}

describe("助手音色 sample on the glasses output", () => {
  it("uses the native glasses player only when this build has both play and stop", () => {
    expect(glassesSamplePlayer(undefined)).toBeUndefined()
    expect(glassesSamplePlayer({playRuntimeSample: async () => ({state: "completed"})})).toBeUndefined()
    let stopped = 0
    const native = glassesSamplePlayer({playRuntimeSample: async () => ({state: "completed"}), stopRuntimeSample: () => {stopped++}})
    expect(native).toBeDefined()
    native!.stop()
    expect(stopped).toBe(1)
  })

  it("plays on the glasses with the Gateway credentials and the exact voice", async () => {
    const native = player(async () => ({state: "completed"}))
    expect(await playSampleOnGlasses(native, credentials, "doubao:v1")).toEqual({kind: "done"})
    expect(native.calls).toEqual([["https://gateway.test", "device-token", "doubao:v1"]])
  })

  it("a stopped sample is simply done", async () => {
    expect(await playSampleOnGlasses(player(async () => ({state: "cancelled"})), credentials, "v")).toEqual({kind: "done"})
  })

  it("falls back to the phone only without a glasses speaker or native player", async () => {
    expect(await playSampleOnGlasses(undefined, credentials, "v")).toEqual({kind: "phone"})
    expect(await playSampleOnGlasses(player(async () => ({state: "no_glasses_output"})), credentials, "v")).toEqual({kind: "phone"})
  })

  it("never plays over a reply, and reports Gateway and native failures", async () => {
    expect(await playSampleOnGlasses(player(async () => ({state: "busy"})), credentials, "v")).toEqual({kind: "error", message: SAMPLE_BUSY})
    expect(await playSampleOnGlasses(player(async () => ({state: "failed", status: 503})), credentials, "v")).toEqual({kind: "error", message: SAMPLE_UNAVAILABLE})
    expect(await playSampleOnGlasses(player(async () => ({state: "failed", status: 502})), credentials, "v")).toEqual({kind: "error", message: SAMPLE_FAILED})
    expect(await playSampleOnGlasses(player(async () => {throw new Error("GLASSES_SPEAKER_REQUIRED")}), credentials, "v")).toEqual({kind: "error", message: SAMPLE_FAILED})
    expect(await playSampleOnGlasses(player(async () => {throw new Error("TARGET_BLUETOOTH_ROUTE_UNAVAILABLE_OR_AMBIGUOUS")}), credentials, "v")).toEqual({kind: "error", message: SAMPLE_FAILED})
  })
})
