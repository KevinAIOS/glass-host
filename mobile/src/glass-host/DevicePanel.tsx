import {Camera} from "lucide-react-native"
import {Action, Field} from "./ui"
import React, {useEffect, useRef, useState, useSyncExternalStore} from "react"
import {Alert, Image, Linking, Pressable, Text, TextInput, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {hostPermissions, hostPlatform} from "./platform"
import {COMMAND_CAPABILITIES, type CommandName, type Event} from "../../../aios/packages/glass-contract/src/index.js"
import {isReleaseCommand, type CommandPayload} from "../../../aios/platform/facade"
import {light, dark} from "./theme"
import {createHostRecovery} from "./host-recovery"
import {requireMetaNative} from "./meta-native"
import {mediaStore} from "./media-native"

const recoverHost = createHostRecovery({
  releaseDevice: () => hostPlatform.execute("aios.device.cancel", {}),
  cancelDelivery: () => mediaStore.cancelDelivery(),
  restart: () => requireMetaNative().restartHost(),
  deadline: (expire) => {
    const timer = setTimeout(expire, 5000)
    return () => clearTimeout(timer)
  },
})

const zh = getLocales()[0]?.languageCode === "zh"
const copy = {
  title: zh ? "设备功能" : "Device controls",
  authorize: zh ? "允许这项操作？" : "Allow this operation?",
  consent: zh
    ? "AIOS 将使用对应的眼镜功能。你可以随时在此撤销授权并停止设备操作。"
    : "AIOS will use this glasses capability. You can revoke access here to stop device operations.",
  allow: zh ? "允许" : "Allow",
  cancel: zh ? "取消" : "Cancel",
  revoked: zh
    ? "已撤销授权并停止当前设备操作。再次操作时可以重新授权。"
    : "Access revoked and current device operations stopped. Grant access again when needed.",
  unsupported: zh ? "当前设备未声明支持这项能力。" : "This capability is not declared for this device.",
  denied: zh
    ? "未获得授权。请允许操作，或在系统设置中恢复所需权限。"
    : "Access denied. Allow the operation or restore the required system permission.",
  failed: zh
    ? "操作未完成，请检查眼镜连接和设备状态后重试。"
    : "Operation failed. Check the glasses connection and device status, then retry.",
  accepted: zh ? "设备已接受操作；最终状态以设备反馈为准。" : "Command accepted; completion follows device feedback.",
  busy: zh ? "正在处理…" : "Working…",
  revoke: zh ? "撤销设备功能授权" : "Revoke device access",
}
function consent(): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(
      copy.authorize,
      copy.consent,
      [
        {text: copy.cancel, style: "cancel", onPress: () => resolve(false)},
        {text: copy.allow, onPress: () => resolve(true)},
      ],
      {cancelable: true, onDismiss: () => resolve(false)},
    ),
  )
}
export type DeviceSection =
  | "camera"
  | "video"
  | "audio"
  | "network"
  | "stream"
  | "display"
  | "advanced"
  | "diagnostics"
  | "privacy"
  | "gallery"
// Keep this controller mounted while navigating: recording IDs belong to the
// ongoing session, not to whichever screen currently shows its controls.
export function DevicePanel({section, visible = true}: {section: DeviceSection; visible?: boolean}) {
  const action = useRef({active: true, revision: 0})
  const palette = useColorScheme() === "dark" ? dark : light
  const snapshot = useSyncExternalStore(hostPlatform.subscribe, hostPlatform.getSnapshot)
  const meta = snapshot.device?.profile === "aios.device.meta-rayban"
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [photo, setPhoto] = useState("")
  const [photoSize, setPhotoSize] = useState<"high" | "max">("high")
  const [assets, setAssets] = useState<Extract<Event, {name: "aios.gallery.assets"}>["payload"]["assets"]>([])
  const [ssid, setSsid] = useState("")
  const [password, setPassword] = useState("")
  const [destination, setDestination] = useState("")
  const [recordingId, setRecordingId] = useState(() => `aios-video-${Date.now()}`)
  const [text, setText] = useState("AIOS")
  const [volume, setVolume] = useState("50")
  const [networkNames, setNetworkNames] = useState<string[]>([])
  const [deviceState, setDeviceState] = useState("")
  useEffect(() => {
    action.current.active = true
    const remove = hostPlatform.onEvent((event: Event) => {
      if (event.name === "aios.gallery.assets") setAssets(event.payload.assets)
      if (event.name === "aios.photo.result") setPhoto(event.payload.uri)
      if (event.name === "aios.wifi.networks") setNetworkNames(event.payload.networks.map((n) => n.ssid))
      if (event.name === "aios.status.snapshot")
        setDeviceState(`${zh ? "电量" : "Battery"} ${event.payload.battery_percent ?? "—"}%`)
      if (event.name === "aios.version.state")
        setDeviceState(
          `${zh ? "固件" : "Firmware"}: ${event.payload.os_version || "—"} · ${event.payload.bridge_version}`,
        )
      if (event.name === "aios.gallery.state")
        setDeviceState(
          `${zh ? "照片" : "Photos"} ${event.payload.photos} · ${zh ? "录像" : "Videos"} ${event.payload.videos}`,
        )
      if (event.name === "aios.error")
        setMessage(event.payload.code === "aios.error.permission_denied" ? copy.denied : copy.failed)
      if (event.name === "aios.video.state" && event.payload.state === "stopped")
        setRecordingId(`aios-video-${Date.now()}`)
      if (event.name === "aios.video.state")
        setDeviceState(
          event.payload.state === "recording"
            ? zh
              ? "正在录像"
              : "Recording"
            : zh
            ? "录像已停止"
            : "Recording stopped",
        )
      if (event.name === "aios.stream.state")
        setDeviceState(`${zh ? "直播状态" : "Stream state"}: ${event.payload.state}`)
    })
    return () => {
      action.current.active = false
      action.current.revision++
      remove()
    }
  }, [])
  async function run<K extends CommandName>(name: K, payload: CommandPayload<K>) {
    const release = isReleaseCommand(name, payload)
    if (busy && !release) return
    const revision = ++action.current.revision
    const current = () => action.current.active && revision === action.current.revision
    setBusy(true)
    setMessage("")
    try {
      const capability = snapshot.capabilities.find((c) => c.id === COMMAND_CAPABILITIES[name])
      if (capability?.declaration !== "supported") {
        setMessage(copy.unsupported)
        return
      }
      if (!release) {
        await hostPermissions.refresh()
        await hostPlatform.refresh()
        if (!current()) return
        const missing = capability.permissions.filter(
          (id) => !hostPlatform.getSnapshot().permissions.some((p) => p.id === id && p.state === "granted"),
        )
        if (missing.length && (!(await consent()) || !(await hostPermissions.grant(missing)))) {
          setMessage(copy.denied)
          return
        }
        await hostPlatform.refresh()
      }
      if (!current()) return
      const result =
        name === "aios.status.clock"
          ? await hostPlatform.execute("aios.status.clock", {timestamp_ms: Date.now()})
          : await hostPlatform.execute(name, payload)
      if (!current()) return
      setMessage(
        result.ok ? copy.accepted : result.error.code === "aios.error.permission_denied" ? copy.denied : copy.failed,
      )
    } catch {
      if (current()) setMessage(copy.failed)
    } finally {
      if (current()) setBusy(false)
    }
  }
  const labelStyle = {color: palette.ink, fontSize: 16, lineHeight: 24} as const
  const field = (label: string, value: string, onChangeText: (v: string) => void, secure = false) => (
    <Field
      label={label}
      value={value}
      onChangeText={onChangeText}
      secureTextEntry={secure}
      autoCapitalize="none"
      autoCorrect={false}
      maxLength={secure ? 128 : 4096}
    />
  )
  const button = <K extends CommandName>(label: string, name: K, payload: CommandPayload<K>) => (
    <Action
      key={name + label}
      id={name}
      label={label}
      secondary
      disabled={busy && !isReleaseCommand(name, payload)}
      onPress={() => void run(name, payload)}
    />
  )
  const shown = (...sections: DeviceSection[]) => ({
    display: visible && sections.includes(section) ? ("flex" as const) : ("none" as const),
  })
  const heading = (label: string) => (
    <Text style={{...labelStyle, fontSize: 19, fontWeight: "600", marginTop: 24, marginBottom: 6}}>{label}</Text>
  )
  return (
    <View
      style={[{gap: 8}, !visible && {display: "none"}]}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}>
      {busy && (
        <Text accessibilityLiveRegion="polite" style={labelStyle}>
          {copy.busy}
        </Text>
      )}
      {!!message && (
        <Text
          accessibilityLiveRegion="polite"
          testID="device-action-result"
          style={{...labelStyle, color: palette.muted}}>
          {message}
        </Text>
      )}
      {!!deviceState && <Text style={labelStyle}>{deviceState}</Text>}
      <View style={shown("diagnostics")}>
        {button(zh ? "刷新设备状态" : "Refresh device status", "aios.status.inspect", {})}
      </View>
      <View style={shown("advanced")}>
        {heading(zh ? "相机设置" : "Camera settings")}
        {[62, 90, 118].map((degrees) =>
          button(`${zh ? "视野" : "Field of view"} ${degrees}°`, "aios.photo.field-of-view", {
            degrees,
            vertical: "center",
          }),
        )}
        {button(zh ? "预热相机 15 秒" : "Warm camera for 15 seconds", "aios.photo.warmup", {
          request_id: recordingId + "-camera",
          size: "high",
          duration_ms: 15000,
        })}
        {button(zh ? "停止预热" : "Stop camera warm-up", "aios.photo.warmup-stop", {
          request_id: recordingId + "-camera",
        })}
        {button(zh ? "文字拍摄调校" : "Text capture tuning", "aios.photo.tuning", {
          noise_reduction: false,
          gain: false,
        })}
        {button(zh ? "恢复相机调校" : "Restore camera tuning", "aios.photo.tuning", {
          noise_reduction: true,
          gain: true,
        })}
        {heading(zh ? "音频设置" : "Audio settings")}
        {(["auto", "host", "device", "bluetooth"] as const).map((source, i) =>
          button(
            zh ? ["自动选择麦克风", "使用手机麦克风", "使用眼镜麦克风", "使用蓝牙麦克风"][i] : `Microphone: ${source}`,
            "aios.microphone.preferred",
            {source},
          ),
        )}
        {button(zh ? "启用语音活动检测" : "Enable voice detection", "aios.microphone.vad", {enabled: true})}
        {button(zh ? "关闭语音活动检测" : "Disable voice detection", "aios.microphone.vad", {enabled: false})}
        {button(zh ? "启用音量门限" : "Enable loudness gate", "aios.microphone.loudness", {enabled: true})}
        {button(zh ? "关闭音量门限" : "Disable loudness gate", "aios.microphone.loudness", {enabled: false})}
        {heading(zh ? "录像设置" : "Recording settings")}
        {meta
          ? button("504×896 · 15 FPS", "aios.video.defaults", {width: 504, height: 896, fps: 15})
          : button("720p · 30 FPS", "aios.video.defaults", {width: 1280, height: 720, fps: 30})}
        {meta
          ? button("504×896 · 24 FPS", "aios.video.defaults", {width: 504, height: 896, fps: 24})
          : button("1080p · 30 FPS", "aios.video.defaults", {width: 1920, height: 1080, fps: 30})}
        {button(zh ? "录像 5 分钟后自动停止" : "Stop recordings after 5 minutes", "aios.video.duration", {
          minutes: 5,
        })}
        {meta
          ? button(zh ? "录像 15 分钟后停止" : "Stop after 15 minutes", "aios.video.duration", {minutes: 15})
          : button(zh ? "由我手动停止录像" : "Stop recordings manually", "aios.video.duration", {minutes: 0})}
        {meta &&
          [20, 30].map((minutes) =>
            button(
              zh ? `录像与直播 ${minutes} 分钟后停止` : `Stop recording and streaming after ${minutes} minutes`,
              "aios.video.duration",
              {minutes},
            ),
          )}
        {heading(zh ? "设备维护" : "Device maintenance")}
        {button(zh ? "检查设备响应" : "Ping device", "aios.status.ping", {})}
        {button(zh ? "同步手机时间" : "Sync phone time", "aios.status.clock", {timestamp_ms: Date.now()})}
      </View>
      <View style={shown("camera")}>
        <View
          style={{
            minHeight: 240,
            borderRadius: 18,
            overflow: "hidden",
            backgroundColor: palette.panel,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            marginBottom: 20,
          }}>
          {photo ? (
            <Image
              source={{uri: photo}}
              accessibilityLabel={zh ? "眼镜拍摄的照片" : "Photo captured by glasses"}
              style={{width: "100%", height: 300}}
              resizeMode="contain"
            />
          ) : (
            <>
              <Camera size={40} color={palette.muted} strokeWidth={1.2} />
              <Text style={{...labelStyle, color: palette.muted}}>
                {zh ? "拍摄后在这里查看照片" : "Your photo will appear here"}
              </Text>
            </>
          )}
        </View>
        {meta && (
          <View
            style={{
              flexDirection: "row",
              borderRadius: 10,
              backgroundColor: palette.line,
              padding: 3,
              gap: 3,
              marginBottom: 16,
            }}>
            {(["high", "max"] as const).map((value, i) => (
              <Pressable
                key={value}
                accessibilityRole="tab"
                accessibilityState={{selected: photoSize === value, disabled: busy}}
                disabled={busy}
                onPress={() => setPhotoSize(value)}
                style={{
                  flex: 1,
                  minHeight: 48,
                  borderRadius: 8,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: photoSize === value ? palette.panel : "transparent",
                }}>
                <Text style={{...labelStyle, fontSize: 14}}>
                  {zh ? ["快速", "高清（较慢）"][i] : ["Quick", "High resolution"][i]}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        <Action
          id="aios.photo.capture"
          label={zh ? "拍照并保存" : "Take and save photo"}
          busy={busy}
          onPress={() =>
            void run("aios.photo.capture", {
              size: meta ? photoSize : "high",
              save: true,
              sound: true,
              compression: "none",
            })
          }
        />
        {meta && button(zh ? "停止相机" : "Stop camera", "aios.device.cancel", {})}
        {meta && (
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              Alert.alert(
                zh ? "恢复 Meta 拍照" : "Recover Meta camera",
                zh
                  ? "确认 Meta AI 中眼镜已连接。若仍拍不到照片，可重新打开 AIOS 恢复连接。当前录音、录像和应用任务会中断，待发送任务会停止；已保存的照片和发送记录会保留。"
                  : "Confirm the glasses are connected in Meta AI. If photos still fail, reopen AIOS to recover the connection. Active recordings, app tasks and pending deliveries will stop; saved media and delivery records are retained.",
                [
                  {text: copy.cancel, style: "cancel"},
                  {
                    text: zh ? "重新打开 AIOS" : "Reopen AIOS",
                    onPress: () => {
                      setBusy(true)
                      void recoverHost().catch(() => {
                        setBusy(false)
                        setMessage(copy.failed)
                      })
                    },
                  },
                  {
                    text: zh ? "打开 AIOS 系统设置" : "Open AIOS system settings",
                    onPress: () => {
                      void Linking.openSettings().catch(() => setMessage(copy.failed))
                    },
                  },
                ],
              )
            }
            style={{minHeight: 48, justifyContent: "center"}}>
            <Text style={{...labelStyle, color: palette.primary}}>
              {zh ? "拍照失败时如何恢复" : "Help with failed photos"}
            </Text>
          </Pressable>
        )}
      </View>
      <View style={shown("gallery")}>
        {button(zh ? "查看相册状态" : "Read gallery status", "aios.gallery.inspect", {})}
        {button(
          meta ? (zh ? "刷新本地相册" : "Refresh local gallery") : zh ? "同步眼镜相册" : "Sync glasses gallery",
          "aios.gallery.sync",
          {},
        )}
        {button(zh ? "取消相册同步" : "Cancel gallery sync", "aios.gallery.cancel", {})}
        {button(zh ? "查看已同步媒体" : "View synced media", "aios.gallery.list", {})}
      </View>
      <View style={shown("video")}>
        {meta && (
          <Text style={{...labelStyle, color: palette.muted}}>
            {zh
              ? "当前 Meta 接入支持无声录像。录制的画面会保存在本机相册。"
              : "This Meta connection records silent video, saved to the local gallery."}
          </Text>
        )}
        {button(
          meta ? (zh ? "开始无声录像" : "Record silent video") : zh ? "开始录像" : "Start recording",
          "aios.video.start",
          {
            recording_id: recordingId,
            save: true,
            sound: true,
          },
        )}
        {button(zh ? "停止录像" : "Stop recording", "aios.video.stop", {recording_id: recordingId})}
      </View>
      <View style={shown("audio")}>
        {button(zh ? "开启麦克风" : "Start microphone", "aios.microphone.configure", {
          enabled: true,
          source: "device",
          encoding: "pcm_s16le",
        })}
        {button(zh ? "关闭麦克风" : "Stop microphone", "aios.microphone.configure", {
          enabled: false,
          source: "device",
          encoding: "pcm_s16le",
        })}
        {field(zh ? "音量（0–100）" : "Volume (0–100)", volume, setVolume)}
        {button(zh ? "设置音量" : "Set volume", "aios.speaker.volume", {level: Number(volume) / 100})}
      </View>
      <View style={shown("network")}>
        {button(zh ? "搜索网络" : "Search networks", "aios.wifi.scan", {})}
        {networkNames.map((name, i) => (
          <Pressable
            key={name + i}
            accessibilityRole="button"
            onPress={() => setSsid(name)}
            style={{minHeight: 48, justifyContent: "center"}}>
            <Text style={labelStyle}>{name}</Text>
          </Pressable>
        ))}
        {field(zh ? "网络名称" : "Network name", ssid, setSsid)}
        {field(zh ? "密码" : "Password", password, setPassword, true)}
        {button(zh ? "连接网络" : "Connect network", "aios.wifi.connect", {ssid, password})}
        {button(zh ? "忘记网络" : "Forget network", "aios.wifi.forget", {ssid})}
        {button(zh ? "开启眼镜热点" : "Enable glasses hotspot", "aios.wifi.hotspot", {enabled: true})}
        {button(zh ? "关闭眼镜热点" : "Disable glasses hotspot", "aios.wifi.hotspot", {enabled: false})}
      </View>
      <View style={shown("stream")}>
        {field(zh ? "推流地址" : "Stream destination", destination, setDestination)}
        {button(
          meta ? (zh ? "开始无声直播" : "Stream silent video") : zh ? "开始直播" : "Start stream",
          "aios.stream.start",
          {destination, capture_audio: !meta},
        )}
        {button(zh ? "停止直播" : "Stop stream", "aios.stream.stop", {})}
      </View>
      <View style={shown("display")}>
        {field(zh ? "显示文字" : "Display text", text, setText)}
        {button(zh ? "显示文字" : "Show text", "aios.display.present", {text})}
        {button(zh ? "清空显示" : "Clear display", "aios.display.clear", {})}
        {button(zh ? "点亮提示灯" : "Enable indicator", "aios.led.set", {
          enabled: true,
          color: "green",
          on_ms: 500,
          off_ms: 500,
          repetitions: 3,
        })}
      </View>
      <View style={shown("diagnostics")}>
        {button(zh ? "读取版本" : "Read versions", "aios.version.inspect", {})}
        {button(zh ? "查看更新状态" : "Read update status", "aios.ota.inspect", {})}
        {button(zh ? "开启运动传感器" : "Enable motion sensor", "aios.imu.configure", {enabled: true})}
        {button(zh ? "关闭运动传感器" : "Disable motion sensor", "aios.imu.configure", {enabled: false})}
      </View>
      <View style={shown("privacy")}>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            hostPermissions.revoke(hostPermissions.snapshot().map((p) => p.id))
            hostPlatform.stop()
            void hostPlatform
              .start()
              .then(() => setMessage(copy.revoked))
              .catch(() => setMessage(copy.failed))
          }}
          style={{minHeight: 48, justifyContent: "center", marginTop: 24}}>
          <Text style={{...labelStyle, color: palette.error}}>{copy.revoke}</Text>
        </Pressable>
      </View>
    </View>
  )
}
