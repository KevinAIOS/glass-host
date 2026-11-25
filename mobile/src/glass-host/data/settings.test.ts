import {
  captureMeta,
  gestureMeta,
  languageLabel,
  normalizeMaxRecording,
  normalizeMic,
  normalizePhotoSize,
  soundMeta,
  videoFps,
  videoResolution,
  videoSettingsFor,
  volumeLevel,
} from "./settings"

test("photo size folds legacy and unknown values the way the old camera screen does", () => {
  expect(normalizePhotoSize("small")).toBe("low")
  expect(normalizePhotoSize("large")).toBe("high")
  expect(normalizePhotoSize("max")).toBe("max")
  expect(normalizePhotoSize(undefined)).toBe("medium")
  expect(normalizePhotoSize("4k")).toBe("medium")
})

test("video settings round-trip through the store's {width, height, fps} object", () => {
  expect(videoResolution({width: 1280, height: 720, fps: 30})).toBe("720p")
  expect(videoResolution({width: 1920, height: 1080, fps: 30})).toBe("1080p")
  expect(videoResolution({width: 3840, height: 2160, fps: 30})).toBe("1080p")
  expect(videoResolution(undefined)).toBe("1080p")
  expect(videoFps({fps: 15})).toBe(15)
  expect(videoFps({fps: 60})).toBe(30)
  expect(videoSettingsFor("720p", 5)).toEqual({width: 1280, height: 720, fps: 5})
  expect(videoSettingsFor("1080p", 30)).toEqual({width: 1920, height: 1080, fps: 30})
})

test("max recording time snaps to an option and defaults to 10 minutes", () => {
  expect(normalizeMaxRecording(undefined)).toBe(10)
  expect(normalizeMaxRecording(4)).toBe(3)
  expect(normalizeMaxRecording(12)).toBe(10)
  expect(normalizeMaxRecording(99)).toBe(20)
  expect(normalizeMaxRecording("x")).toBe(10)
})

test("microphone and volume values stay inside what the device accepts", () => {
  expect(normalizeMic("phone")).toBe("phone")
  expect(normalizeMic("tv")).toBe("auto")
  expect(normalizeMic(undefined)).toBe("auto")
  expect(volumeLevel(50)).toBe(0.5)
  expect(volumeLevel(140)).toBe(1)
  expect(volumeLevel(-3)).toBe(0)
  expect(volumeLevel(Number.NaN)).toBe(0.5)
})

test("the language row names the phone's locale", () => {
  expect(languageLabel("zh-Hans-CN")).toBe("中文")
  expect(languageLabel("zh-Hant-TW")).toBe("繁體中文")
  expect(languageLabel("en-US")).toBe("English")
  expect(languageLabel("pt-BR")).toBe("pt-BR")
  expect(languageLabel(undefined)).toBe("跟随系统")
})

test("device-page row metas read from the stored values", () => {
  expect(soundMeta("glasses")).toBe("麦克风 · 眼镜的麦克风")
  expect(gestureMeta(true)).toBe("按一下拍照")
  expect(gestureMeta(false)).toBe("按键不做事")
  expect(captureMeta("max", {width: 1920, height: 1080, fps: 30}, 10)).toBe("最高 · 1080p 30 帧 · 最长 10 分钟")
  expect(captureMeta(undefined, undefined, undefined)).toBe("中 · 1080p 30 帧 · 最长 10 分钟")
})
