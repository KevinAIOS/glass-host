import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"
import {URL} from "node:url"
import ts from "typescript"
import {BuiltinAssistantSpeech} from "./builtin-assistant-speech"
import {runSentenceTtsPipeline} from "../../modules/engine/src/services/SentenceTtsPipeline"
import {prepareTtsSentences} from "../../modules/engine/src/services/TtsTextSanitizer"

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const wav = "UklGRgQAAABXQVZF"
function speechFixture() {
  let account: string | null = "alice"
  let voice = "doubao:chosen",
    token = 0,
    cleaned = 0
  const requests: unknown[] = []
  const speech = new BuiltinAssistantSpeech({
    account: () => account,
    token: () => `builtin_${++token}`,
    request: async (body) => {
      requests.push(body)
      return {audio_base64: wav, mime_type: "audio/wav", voice, source: "assistant"}
    },
    save: async (_base64, id) => ({
      audioUrl: `file:///${id}.wav`,
      cleanup: () => {
        cleaned++
      },
    }),
  })
  return {
    speech,
    requests,
    cleanupCount: () => cleaned,
    setAccount: (value: string | null) => {
      account = value
    },
    setVoice: (value: string) => {
      voice = value
    },
  }
}

// Execute the production speaker handler with only audio, configuration and bridge ports isolated.
function runtimeFixture(speech = speechFixture().speech) {
  const source = readFileSync(
    new URL("../../modules/engine/src/services/LocalMiniappRuntime.ts", import.meta.url),
    "utf8",
  )
  const methods = source.slice(
    source.indexOf("  private async handleSpeak("),
    source.indexOf("  private async handleRgbLed("),
  )
  const wrapped = `class SpeakerHarness {
    speechRuns = new Map(); results = []; states = []; work = []; traces = [];
    markHostSpeechTrace(id, trace) {this.traces.push({id, trace})}
    sendResult(...args) {this.results.push(args)}
    setSpeakerState(...args) {this.states.push(args)}
    trackTeardown(_name, work) {this.work.push(work)}
    ${methods}
  }`
  const js = ts.transpileModule(wrapped, {
    compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None},
  }).outputText
  const plays: {requestId: string; audioUrl: string; volume: number; stopOtherAudio: boolean}[] = []
  const cancelled: string[] = []
  const callbacks: Array<() => void> = []
  let offline = 0
  const ports = {
    prepareTtsSentences,
    runSentenceTtsPipeline,
    LOG_TAG: "test speaker",
    getConfigValues: () => ({builtinSpeech: speech}),
    MiniappErrorCode: {TTS_UPSTREAM_ERROR: "TTS_UPSTREAM_ERROR", TTS_LOCAL_UNAVAILABLE: "TTS_LOCAL_UNAVAILABLE"},
    cloudClientService: {
      isConnected: () => false,
      tts: {
        speak: async () => {
          throw new Error("old cloud unavailable")
        },
      },
    },
    ttsModelManager: {
      getAvailableLanguages: () => [{code: "zh"}],
      isModelAvailable: async () => true,
      synthesizeToFile: async () => {
        offline++
        return {audioUrl: "file:///offline.wav"}
      },
    },
    audioPlaybackService: {
      play: (
        request: (typeof plays)[number],
        callback: (id: string, success: boolean, error: null, duration: number, reason: string) => void,
      ) => {
        plays.push(request)
        callbacks.push(() => callback(request.requestId, true, null, 100, "completed"))
      },
      cancelPlayback: (id: string) => {
        cancelled.push(id)
        callbacks.shift()?.()
      },
    },
  }
  const Harness = new Function(...Object.keys(ports), js + ";return SpeakerHarness;")(...Object.values(ports))
  const runtime = new Harness()
  return {runtime, plays, cancelled, callbacks, offlineCount: () => offline}
}

test("ordinary built-in speech uses selected assistant audio with the existing playback volume and stop options", async () => {
  const s = speechFixture(),
    f = runtimeFixture(s.speech)
  await f.runtime.handleSpeak(
    "local.aios.reminders",
    {text: "5 分钟后喝水。", volume: 0.7, stopOtherAudio: false},
    "reminder_1",
  )
  await flush()
  expect(f.plays[0]).toMatchObject({audioUrl: "file:///builtin_1.wav", volume: 0.7, stopOtherAudio: false})
  expect(f.offlineCount()).toBe(0)
  f.callbacks.shift()?.()
  await flush()
  expect(f.runtime.results[0].slice(0, 3)).toEqual(["local.aios.reminders", "reminder_1", true])
  expect(f.runtime.results[0][3].completed).toBe(true)
  expect(s.cleanupCount()).toBe(1)
})

test("long built-in speech preserves all text across the existing bounded sentence pipeline", async () => {
  const s = speechFixture(),
    f = runtimeFixture(s.speech)
  const text = "提醒你今天还有这些安排🙂".repeat(35)
  await f.runtime.handleSpeak("local.aios.insight", {text, enableSanitization: false}, "long_1")
  for (let i = 0; i < 20; i++) {
    await flush()
    f.callbacks.shift()?.()
  }
  await flush()
  const sent = s.requests as {text: string}[]
  expect(sent.length).toBeGreaterThan(1)
  expect(sent.map((value) => value.text).join("")).toBe(text)
  expect(sent.every((value) => value.text.length <= 180 && !/[\uD800-\uDBFF]$/.test(value.text))).toBe(true)
  expect(s.cleanupCount()).toBe(sent.length)
  expect(f.runtime.results[0][3].completed).toBe(true)
})

test("stopping a built-in speech while synthesis is pending aborts it and prevents late playback", async () => {
  let release!: () => void, signal: AbortSignal | undefined
  const s = speechFixture()
  const synthesize = s.speech.synthesize.bind(s.speech)
  s.speech.synthesize = async (name, text, nextSignal) => {
    signal = nextSignal
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return synthesize(name, text, nextSignal)
  }
  const f = runtimeFixture(s.speech)
  const pending = f.runtime.handleSpeak("local.aios.reminders", {text: "记得喝水"}, "pending_1")
  await flush()
  f.runtime.cancelSpeech("local.aios.reminders")
  expect(signal?.aborted).toBe(true)
  release()
  await pending
  await flush()
  expect(f.plays).toHaveLength(0)
  expect(f.offlineCount()).toBe(0)
  expect(f.runtime.results[0][3].completed).toBe(false)
})

test("provider failure returns the existing speaker error without offline fallback", async () => {
  const s = speechFixture()
  s.speech.synthesize = async () => {
    throw new Error("assistant_voice_unavailable")
  }
  const f = runtimeFixture(s.speech)
  await f.runtime.handleSpeak("local.aios.reminders", {text: "喝水。"}, "failed_1")
  expect(f.offlineCount()).toBe(0)
  expect(f.plays).toHaveLength(0)
  expect(f.runtime.results[0][2]).toBe(false)
  expect(f.runtime.results[0][4]).toMatchObject({message: "assistant_voice_unavailable"})
})

test("stopping current playback also discards the already synthesized next sentence", async () => {
  const s = speechFixture(),
    f = runtimeFixture(s.speech)
  await f.runtime.handleSpeak("local.aios.insight", {text: ["第一句。", "第二句。"]}, "stop_1")
  await flush()
  expect(s.requests).toHaveLength(2)
  f.runtime.cancelSpeech("local.aios.insight")
  await flush()
  expect(f.cancelled).toEqual(["stop_1_sentence_0"])
  expect(f.plays).toHaveLength(1)
  expect(s.cleanupCount()).toBe(2)
  expect(f.runtime.results).toHaveLength(1)
  expect(f.runtime.results[0][3].completed).toBe(false)
})

test("third-party Apps and explicitly local requests keep their existing routing", async () => {
  for (const [name, payload] of [
    ["marketplace.developer", {text: "开发者声音。"}],
    ["local.aios.reminders", {text: "离线。", forceLocal: true}],
  ]) {
    const s = speechFixture(),
      f = runtimeFixture(s.speech)
    await f.runtime.handleSpeak(name, payload, "legacy_1")
    await flush()
    expect(s.requests).toHaveLength(0)
    expect(f.offlineCount()).toBe(1)
    f.callbacks.shift()?.()
    await flush()
  }
})

test("account changes reject late audio and clean a file written before cancellation", async () => {
  let account = "alice",
    cleaned = false
  const saved = new BuiltinAssistantSpeech({
    account: () => account,
    token: () => "late_1",
    request: async () => ({audio_base64: wav, mime_type: "audio/wav", voice: "doubao:chosen", source: "assistant"}),
    save: async () => {
      account = "bob"
      return {
        audioUrl: "file:///late.wav",
        cleanup: () => {
          cleaned = true
        },
      }
    },
  })
  await expect(saved.synthesize("local.aios.reminders", "喝水。", new AbortController().signal)).rejects.toThrow(
    "SPEECH_CANCELLED",
  )
  expect(cleaned).toBe(true)
})


test("host code trace follows actual per-sentence player ids", async () => {
  const f = runtimeFixture()
  const trace = {sessionId: "code:pills", runId: "code:o1", outputId: "o1", traceIds: ["frame1"]}
  await f.runtime.handleSpeak("local.aios.reminders", {text: "第一句。第二句。"}, "host_tts_1", undefined, trace)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(f.runtime.traces[0]).toEqual({id: f.plays[0].requestId, trace})
  expect(f.plays[0].requestId).toContain("_sentence_0")
  f.callbacks.shift()?.()
  await new Promise(resolve => setTimeout(resolve, 0))
  if (f.plays.length > 1) expect(f.runtime.traces[1]).toEqual({id: f.plays[1].requestId, trace})
  f.callbacks.shift()?.()
  await Promise.all(f.runtime.work)
})
