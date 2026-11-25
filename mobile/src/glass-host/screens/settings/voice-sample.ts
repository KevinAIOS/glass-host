/**
 * Where the 「助手音色」 sample plays. With glasses selected it goes through the same native
 * glasses output as kola's replies: that output takes no audio focus from the always-on glasses
 * microphone capture, and the voice chain ignores the microphone while the sample plays (it hears
 * the sample). A phone player (expo-audio) took the focus, broke the capture and was heard as
 * speech. Without a glasses speaker nothing is capturing, so the phone player is fine.
 */

export type GlassesSampleResult = {state: "completed" | "cancelled" | "busy" | "no_glasses_output" | "failed"; status?: number}
/** The native glasses sample player (BluetoothSdk.playRuntimeSample / stopRuntimeSample). */
export type GlassesSamplePlayer = {
  play(gatewayBaseUrl: string, gatewayToken: string, voice: string): Promise<GlassesSampleResult>
  stop(): void
}
/** done: played, or stopped. phone: no glasses speaker, play it on the phone. error: show the message. */
export type SampleOutcome = {kind: "done"} | {kind: "phone"} | {kind: "error"; message: string}

export const SAMPLE_UNAVAILABLE = "这家的声音还没开通，暂时听不了"
export const SAMPLE_FAILED = "试听没成功，稍后再试"
export const SAMPLE_BUSY = "可乐正在说话，说完再试听"

export const sampleHttpError = (status?: number) => (status === 503 ? SAMPLE_UNAVAILABLE : SAMPLE_FAILED)

/** The native player when this build has one (Android); otherwise undefined (phone player). */
export function glassesSamplePlayer(sdk: {
  playRuntimeSample?: GlassesSamplePlayer["play"]
  stopRuntimeSample?: () => void
} | null | undefined): GlassesSamplePlayer | undefined {
  if (typeof sdk?.playRuntimeSample !== "function" || typeof sdk.stopRuntimeSample !== "function") return undefined
  return {play: (url, token, voice) => sdk.playRuntimeSample!(url, token, voice), stop: () => sdk.stopRuntimeSample!()}
}

export async function playSampleOnGlasses(
  player: GlassesSamplePlayer | undefined,
  credentials: {baseUrl: string; token: string},
  voice: string,
): Promise<SampleOutcome> {
  if (!player) return {kind: "phone"}
  let result: GlassesSampleResult
  try {
    result = await player.play(credentials.baseUrl, credentials.token, voice)
  } catch {
    return {kind: "error", message: SAMPLE_FAILED}
  }
  switch (result?.state) {
    case "completed":
    case "cancelled":
      return {kind: "done"}
    case "no_glasses_output":
      return {kind: "phone"}
    case "busy":
      return {kind: "error", message: SAMPLE_BUSY}
    case "failed":
      return {kind: "error", message: sampleHttpError(result.status)}
    default:
      return {kind: "error", message: SAMPLE_FAILED}
  }
}
