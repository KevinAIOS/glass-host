import {speechSentences} from "./runtime-voice"
import type {SentenceAudio} from "../../modules/engine/src/services/SentenceTtsPipeline"

const BUILTIN_SPEAKERS = new Set([
  "local.aios.reminders",
  "local.aios.insight",
  "local.aios.run",
  "local.aios.navigation",
])
type SpeechAudio = {audio_base64: string; mime_type: "audio/wav"; voice: string; source: "assistant"}

/** Only ordinary built-in App speech uses the account's assistant. Experience voices keep their path. */
export class BuiltinAssistantSpeech {
  constructor(
    private ports: {
      account(): string | null
      request(
        body: {text: string; token: string; source: "assistant"; format: "wav_base64"},
        signal: AbortSignal,
      ): Promise<unknown>
      save(base64: string, token: string): Promise<SentenceAudio>
      token(): string
      resolved?(packageName: string, voice: string): void
    },
  ) {}

  handles(packageName: string) {
    return BUILTIN_SPEAKERS.has(packageName)
  }
  sentences(text: string[]) {
    return text.flatMap((sentence) => speechSentences(sentence, true).sentences)
  }

  async synthesize(packageName: string, text: string, signal: AbortSignal): Promise<SentenceAudio> {
    if (!this.handles(packageName)) throw new Error("ASSISTANT_SPEECH_NOT_BUILTIN")
    const owner = this.ports.account()
    if (!owner) throw new Error("请先登录 AIOS，才能使用助手声音。")
    if (signal.aborted) throw new Error("SPEECH_CANCELLED")
    const token = this.ports.token()
    const response = await this.ports.request({text, token, source: "assistant", format: "wav_base64"}, signal)
    if (signal.aborted || this.ports.account() !== owner) throw new Error("SPEECH_CANCELLED")
    const value = response as Partial<SpeechAudio> | null
    if (
      !value ||
      value.source !== "assistant" ||
      value.mime_type !== "audio/wav" ||
      typeof value.voice !== "string" ||
      typeof value.audio_base64 !== "string" ||
      !value.audio_base64.startsWith("UklGR") ||
      value.audio_base64.length > 3_840_060 ||
      value.audio_base64.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value.audio_base64)
    )
      throw new Error("助手语音服务没有返回有效音频。")
    const audio = await this.ports.save(value.audio_base64, token)
    if (signal.aborted || this.ports.account() !== owner) {
      await audio.cleanup?.()
      throw new Error("SPEECH_CANCELLED")
    }
    this.ports.resolved?.(packageName, value.voice)
    return audio
  }
}
