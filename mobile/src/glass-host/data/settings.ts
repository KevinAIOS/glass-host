/**
 * 声音 / 语言 / 手势和按键 / 拍照与录像 on the Hub device page, mapped to the
 * real settings the legacy screens persist:
 *
 *   声音      preferred_mic (engine settings store, synced to the glasses)
 *             + 音量: the `aios.speaker.volume` device command (not persisted; legacy did not either)
 *   语言      the phone's system locale — AIOS has no language setting of its own
 *   手势和按键 default_button_action_enabled (engine settings store)
 *   拍照与录像 button_photo_size / button_video_settings / button_max_recording_time (engine settings store)
 *
 * The values are the ones mobile/src/app/miniapps/settings/camera.tsx and
 * components/glasses/settings/MicrophoneSelector.tsx read and write, so the
 * Hub and the legacy UI stay in sync. No react-native import: testable under bun.
 */

export type DeviceSettingsSection = "sound" | "language" | "gesture" | "capture"
export const sectionTitle: Record<DeviceSettingsSection, string> = {
  sound: "声音",
  language: "语言",
  gesture: "手势和按键",
  capture: "拍照与录像",
}

export type Option<K extends string | number> = {key: K; label: string; hint?: string}

// ---------------------------------------------------------------- 声音
export type PreferredMic = "auto" | "glasses" | "phone" | "bluetooth"
export const MIC_OPTIONS: Option<PreferredMic>[] = [
  {key: "auto", label: "自动", hint: "推荐 · 有眼镜用眼镜，没有就用手机"},
  {key: "glasses", label: "眼镜的麦克风"},
  {key: "phone", label: "手机的麦克风"},
  {key: "bluetooth", label: "蓝牙耳机"},
]
export function normalizeMic(value: unknown): PreferredMic {
  return MIC_OPTIONS.some((o) => o.key === value) ? (value as PreferredMic) : "auto"
}
/** 0–100 on the slider → 0–1 for `aios.speaker.volume`. */
export function volumeLevel(percent: number): number {
  if (!Number.isFinite(percent)) return 0.5
  return Math.min(1, Math.max(0, Math.round(percent) / 100))
}

// ---------------------------------------------------------------- 语言
/** What the phone is set to, in its own words. */
export function languageLabel(tag: string | undefined): string {
  const code = (tag ?? "").toLowerCase()
  if (code.startsWith("zh")) return code.includes("hant") || code.includes("-tw") || code.includes("-hk") ? "繁體中文" : "中文"
  if (code.startsWith("en")) return "English"
  if (code.startsWith("ja")) return "日本語"
  if (code.startsWith("ko")) return "한국어"
  if (code.startsWith("es")) return "Español"
  if (code.startsWith("fr")) return "Français"
  if (code.startsWith("ar")) return "العربية"
  if (code.startsWith("hi")) return "हिन्दी"
  return tag?.trim() || "跟随系统"
}

// ---------------------------------------------------------------- 拍照与录像
export type PhotoSize = "low" | "medium" | "high" | "max"
export const PHOTO_SIZE_OPTIONS: Option<PhotoSize>[] = [
  {key: "low", label: "低", hint: "960 × 720"},
  {key: "medium", label: "中", hint: "1440 × 1088"},
  {key: "high", label: "高", hint: "3264 × 2448"},
  {key: "max", label: "最高", hint: "4032 × 3024"},
]
/** Same folding as the legacy camera settings: old small/large values and unknowns land on a supported size. */
export function normalizePhotoSize(value: unknown): PhotoSize {
  switch (value) {
    case "small":
      return "low"
    case "large":
      return "high"
    case "low":
    case "medium":
    case "high":
    case "max":
      return value
    default:
      return "medium"
  }
}

export type VideoResolution = "720p" | "1080p"
export const VIDEO_RESOLUTION_OPTIONS: Option<VideoResolution>[] = [
  {key: "720p", label: "720p", hint: "1280 × 720"},
  {key: "1080p", label: "1080p", hint: "1920 × 1080"},
]
export type VideoFps = 30 | 15 | 5
export const VIDEO_FPS_OPTIONS: Option<VideoFps>[] = [
  {key: 30, label: "30 帧"},
  {key: 15, label: "15 帧"},
  {key: 5, label: "5 帧"},
]
export type VideoSettings = {width: number; height: number; fps: number}
/** The glasses only record 1080p / 720p; anything else stored (legacy 1440p / 4K) folds to 1080p. */
export function videoResolution(v: Partial<VideoSettings> | undefined): VideoResolution {
  return v?.width === 1280 && v?.height === 720 ? "720p" : "1080p"
}
export function videoFps(v: Partial<VideoSettings> | undefined): VideoFps {
  return VIDEO_FPS_OPTIONS.some((o) => o.key === v?.fps) ? (v!.fps as VideoFps) : 30
}
export function videoSettingsFor(resolution: VideoResolution, fps: VideoFps): VideoSettings {
  return resolution === "720p" ? {width: 1280, height: 720, fps} : {width: 1920, height: 1080, fps}
}

export type MaxRecordingMinutes = 3 | 5 | 10 | 15 | 20
export const MAX_RECORDING_OPTIONS: Option<MaxRecordingMinutes>[] = [
  {key: 3, label: "3 分钟"},
  {key: 5, label: "5 分钟"},
  {key: 10, label: "10 分钟"},
  {key: 15, label: "15 分钟"},
  {key: 20, label: "20 分钟"},
]
/** Stored minutes → the nearest option (the store default is 10). */
export function normalizeMaxRecording(value: unknown): MaxRecordingMinutes {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 10
  return MAX_RECORDING_OPTIONS.reduce((best, o) => (Math.abs(o.key - n) < Math.abs(best - n) ? o.key : best), 10 as MaxRecordingMinutes)
}

// ---------------------------------------------------------------- row metas on the device page
/** 麦克风 · 自动 */
export const soundMeta = (mic: unknown) => `麦克风 · ${MIC_OPTIONS.find((o) => o.key === normalizeMic(mic))!.label}`
/** 按一下拍照 / 按键不做事 */
export const gestureMeta = (enabled: unknown) => (enabled === false ? "按键不做事" : "按一下拍照")
/** 最高 · 1080p 30 帧 · 最长 10 分钟 */
export function captureMeta(photoSize: unknown, video: Partial<VideoSettings> | undefined, minutes: unknown) {
  const size = PHOTO_SIZE_OPTIONS.find((o) => o.key === normalizePhotoSize(photoSize))!.label
  return `${size} · ${videoResolution(video)} ${videoFps(video)} 帧 · 最长 ${normalizeMaxRecording(minutes)} 分钟`
}
