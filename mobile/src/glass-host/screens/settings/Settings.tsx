import Slider from "@react-native-community/slider"
import React, {useState, useSyncExternalStore} from "react"
import {Linking, Text, View} from "react-native"
import {getLocales} from "expo-localization"
import {CheckGlyph, Card, HubSwitch, ListRow, NavBack, Note, Page, SectionLabel} from "../../components/primitives"
import {
  MAX_RECORDING_OPTIONS,
  MIC_OPTIONS,
  PHOTO_SIZE_OPTIONS,
  VIDEO_FPS_OPTIONS,
  VIDEO_RESOLUTION_OPTIONS,
  languageLabel,
  normalizeMaxRecording,
  normalizeMic,
  normalizePhotoSize,
  sectionTitle,
  videoFps,
  videoResolution,
  videoSettingsFor,
  volumeLevel,
  type DeviceSettingsSection,
  type Option,
  type PreferredMic,
  type VideoSettings,
} from "../../data/settings"
import {META_PROFILE} from "../../data/firmware"
import {SETTINGS, useSetting} from "../../../../modules/engine/src/stores/settings"
import {hostPlatform} from "../../platform"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"

export type {DeviceSettingsSection} from "../../data/settings"

const c = hub.color

/**
 * SETDevice 的四行：声音 / 语言 / 手势和按键 / 拍照与录像。每一行在这里直接改，
 * 存的地方和旧版设置页一样（engine settings store），所以两边始终一致。
 * The device page opens it with `{name: "device-settings", section}`.
 */
export function DeviceSettings({section}: {section: DeviceSettingsSection}) {
  const h = useHub()
  return (
    <View style={{flex: 1}} testID={`settings-${section}`}>
      <NavBack label="眼镜" onPress={h.nav.back} />
      <Page>
        <Text accessibilityRole="header" style={{paddingTop: 8, paddingBottom: 20, fontSize: 28, fontWeight: "600", letterSpacing: -0.84, lineHeight: 32, color: c.ink}}>
          {sectionTitle[section]}
        </Text>
        {section === "sound" && <SoundSettings />}
        {section === "language" && <LanguageSettings />}
        {section === "gesture" && <GestureSettings />}
        {section === "capture" && <CaptureSettings />}
      </Page>
    </View>
  )
}

const useMetaGlasses = () => useSyncExternalStore(hostPlatform.subscribe, hostPlatform.getSnapshot).device?.profile === META_PROFILE

/** 声音: which microphone (persisted, synced to the glasses) and the speaker volume (sent to the glasses). */
export function SoundSettings() {
  const [mic, setMic] = useSetting<string | undefined>(SETTINGS.preferred_mic.key)
  const [volume, setVolume] = useState(50)
  const [volumeNote, setVolumeNote] = useState<string | null>(null)
  const meta = useMetaGlasses()
  const send = async (percent: number) => {
    setVolume(percent)
    try {
      const result = await hostPlatform.execute("aios.speaker.volume", {level: volumeLevel(percent)})
      setVolumeNote(result.ok ? `已设到 ${Math.round(percent)}%` : "这副眼镜不让 AIOS 调音量")
    } catch {
      setVolumeNote("眼镜没连上，没设成")
    }
  }
  return (
    <>
      <SectionLabel title="用哪个麦克风" />
      <Options options={MIC_OPTIONS} value={normalizeMic(mic)} onChange={(v: PreferredMic) => void setMic(v)} testID="mic" />
      <View style={{height: 18}} />
      <SectionLabel title="眼镜的音量" />
      <Card radius={hub.radius.tile} style={{paddingVertical: 12, paddingHorizontal: 16}}>
        {meta ? (
          <Text style={[hubType.meta, {color: c.weak}]}>这副眼镜的音量跟着手机的蓝牙音量走，用手机的音量键调。</Text>
        ) : (
          <>
            <Slider
              testID="volume"
              accessibilityLabel="音量"
              minimumValue={0}
              maximumValue={100}
              step={5}
              value={volume}
              onSlidingComplete={(v) => void send(v)}
              minimumTrackTintColor={c.accent}
              maximumTrackTintColor={c.switchOff}
              thumbTintColor={c.white}
            />
            <Text style={[hubType.meta, numeric, {color: c.weak, marginTop: 4}]}>{volumeNote ?? "松手就设到眼镜上"}</Text>
          </>
        )}
      </Card>
    </>
  )
}

/** 语言: AIOS follows the phone; the row says which and opens the system settings. */
export function LanguageSettings() {
  const tag = getLocales()[0]?.languageTag
  return (
    <>
      <Card radius={hub.radius.tile}>
        <ListRow title="AIOS 的语言" meta={languageLabel(tag)} right={null} pad={[12, 14]} last />
      </Card>
      <Note style={{marginTop: 12, paddingHorizontal: 4}}>AIOS 跟着手机的系统语言走，还没有单独的语言设置。要换，去系统设置里改语言。</Note>
      <View style={{marginTop: 14}}>
        <Card radius={hub.radius.tile}>
          <ListRow title="去系统设置" testID="open-system-settings" pad={[12, 14]} last onPress={() => void Linking.openSettings().catch(() => {})} />
        </Card>
      </View>
    </>
  )
}

/** 手势和按键: whether a press of the glasses button captures (persisted). */
export function GestureSettings() {
  const [enabled, setEnabled] = useSetting<boolean | undefined>(SETTINGS.default_button_action_enabled.key)
  const meta = useMetaGlasses()
  const on = enabled !== false
  return (
    <>
      <Card radius={hub.radius.tile}>
        <ListRow
          title="按一下按键就拍"
          meta={meta ? "这副眼镜的按键由 Meta AI 管，AIOS 收不到" : on ? "按一下拍照，没有 Experience 接手时生效" : "按键什么都不做"}
          right={<HubSwitch label="按一下按键就拍" value={on} disabled={meta} testID="button-action" onChange={(v) => void setEnabled(v)} />}
          pad={[12, 14]}
          last
        />
      </Card>
      <Note style={{marginTop: 12, paddingHorizontal: 4}}>
        {meta ? "Ray-Ban Meta 的按键和触控都由 Meta AI 处理，AIOS 这边改不了。" : "正在用按键的 Experience 会先拿到这次按键；没有的话就按这里的设置来。"}
      </Note>
    </>
  )
}

/** 拍照与录像: photo size, video resolution / frame rate, longest recording (all persisted, synced to the glasses). */
export function CaptureSettings() {
  const [photoSize, setPhotoSize] = useSetting<string | undefined>(SETTINGS.button_photo_size.key)
  const [video, setVideo] = useSetting<Partial<VideoSettings> | undefined>(SETTINGS.button_video_settings.key)
  const [minutes, setMinutes] = useSetting<number | undefined>(SETTINGS.button_max_recording_time.key)
  const resolution = videoResolution(video)
  const fps = videoFps(video)
  return (
    <>
      <SectionLabel title="照片" />
      <Options options={PHOTO_SIZE_OPTIONS} value={normalizePhotoSize(photoSize)} onChange={(v) => void setPhotoSize(v)} testID="photo-size" />
      <View style={{height: 18}} />
      <SectionLabel title="录像" />
      <Options options={VIDEO_RESOLUTION_OPTIONS} value={resolution} onChange={(v) => void setVideo(videoSettingsFor(v, fps))} testID="video-resolution" />
      <View style={{height: 10}} />
      <Options options={VIDEO_FPS_OPTIONS} value={fps} onChange={(v) => void setVideo(videoSettingsFor(resolution, v))} testID="video-fps" />
      <View style={{height: 18}} />
      <SectionLabel title="一次最长录" />
      <Options options={MAX_RECORDING_OPTIONS} value={normalizeMaxRecording(minutes)} onChange={(v) => void setMinutes(v)} testID="max-recording" />
      <Note style={{marginTop: 12, paddingHorizontal: 4}}>眼镜没连上时先存在手机里，连上后同步过去。</Note>
    </>
  )
}

/** One card of single-choice rows; the chosen one gets the check. */
function Options<K extends string | number>({options, value, onChange, testID}: {options: Option<K>[]; value: K; onChange(value: K): void; testID: string}) {
  return (
    <Card radius={hub.radius.tile}>
      {options.map((o, i) => {
        const on = o.key === value
        return (
          <ListRow
            key={String(o.key)}
            testID={`${testID}-${o.key}`}
            accessibilityLabel={`${o.label}${on ? "，已选" : ""}`}
            title={o.label}
            meta={o.hint}
            pad={[12, 14]}
            last={i === options.length - 1}
            onPress={() => {
              if (!on) onChange(o.key)
            }}
            right={
              on ? (
                <View style={{width: 20, height: 20, borderRadius: 10, backgroundColor: c.accent, alignItems: "center", justifyContent: "center"}}>
                  <CheckGlyph />
                </View>
              ) : (
                <View style={{width: 20, height: 20}} />
              )
            }
          />
        )
      })}
    </Card>
  )
}
