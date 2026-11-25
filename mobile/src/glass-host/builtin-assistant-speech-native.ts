import * as fs from "expo-file-system/legacy"
import {BuiltinAssistantSpeech} from "./builtin-assistant-speech"
import {currentSession} from "./data/account"

export const builtinAssistantSpeech = new BuiltinAssistantSpeech({
  account: () => {
    const session = currentSession()
    return session ? `${session.userId}:${session.token}` : null
  },
  async request(body, signal) {
    // Use the existing authenticated connector and its account-binding recovery.
    const {runtimeWorkbench} = await import("./runtime-host")
    return runtimeWorkbench.gateway("/v1/voice/speech", body, "POST", signal)
  },
  token: () =>
    `builtin_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")}`,
  async save(base64, token) {
    if (!fs.cacheDirectory) throw new Error("助手语音临时存储不可用。")
    const uri = `${fs.cacheDirectory}${token}.wav`
    try {
      await fs.writeAsStringAsync(uri, base64, {encoding: fs.EncodingType.Base64})
    } catch (error) {
      await fs.deleteAsync(uri, {idempotent: true}).catch(() => {})
      throw error
    }
    return {audioUrl: uri, cleanup: () => fs.deleteAsync(uri, {idempotent: true})}
  },
  resolved: (packageName, voice) => console.info("AIOS_BUILTIN_ASSISTANT_VOICE", {packageName, voice}),
})
