import React, {useEffect, useRef} from "react"
import {Animated, Text, View} from "react-native"
import {getLocales} from "expo-localization"
import {BatteryWarning} from "lucide-react-native"
import {FadingGlassesArtwork} from "../../GlassesArtwork"
import {BreathingDot, Card, EmptyState, ListRow, NavBack, Page, Press} from "../../components/primitives"
import {duration, timing} from "../../components/motion"
import {companionApp, useDevices, type DeviceGateway, type Glasses} from "../../data/device"
import {batterySeverity} from "../../data/battery"
import {clock, remaining} from "../../data/format"
import {captureMeta, gestureMeta, languageLabel, soundMeta, type VideoSettings} from "../../data/settings"
import {useQuery} from "../../data/store"
import type {Home} from "../../data/types"
import {glassesHasArtwork} from "../../glasses-model"
import {SETTINGS, useSetting} from "../../../../modules/engine/src/stores/settings"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import {openPairing, openX3AudioPairing} from "./Pairing"
import {assistantVoiceMeta} from "./AssistantVoice"
import type {HubRoute} from "../routes"

const c = hub.color

/** Same status line as the home device card. */
export function deviceLine(d: Glasses) {
  if (d.linkReason === "meta-authorization") return "等待 Meta AI 授权"
  if (d.linkReason === "meta-unavailable") return "眼镜没连到 Meta AI"
  if (d.linkReason === "firmware-incompatible") return "眼镜固件暂不兼容"
  const last = d.lastSeen ? ` · 上次 ${clock(d.lastSeen)}` : ""
  const level = d.battery !== undefined ? ` · ${d.battery}%` : ""
  switch (d.phase) {
    case "connected":
      return d.inCase
        ? `在盒子里${level}`
        : ["已连接", d.battery !== undefined ? `${d.battery}%` : null, d.charging ? "充电中" : batterySeverity(d.battery, d.charging) === "critical" ? "电量很低" : batterySeverity(d.battery, d.charging) === "low" ? "电量低" : null, d.remainingMinutes ? remaining(d.remainingMinutes) : null].filter(Boolean).join(" · ")
    case "nearby":
      return `就在附近，但连不上${last}`
    case "away":
      return d.standby ? "未连接" : `未连接${last}`
    case "reconnecting":
      return d.switching ? "正在连接这副" : "刚断开 · 就在附近"
    case "failed":
      return "连不上 · 已经试了 3 次"
    case "battery":
      return `没电了，已断开${last}`
    case "in-case":
      return `在盒子里，已断开${last}`
  }
}
/** 断开 AIOS Glass G1？ — what stops, from GET /home. */
export function disconnectMessage(home: Pick<Home, "happening" | "guarding"> | undefined) {
  const parts: string[] = []
  const live = home?.happening.find((r) => r.mode === "realtime") ?? home?.happening[0]
  if (live) parts.push(`${live.name}正在用它记录，断开后改用手机麦克风。`)
  const n = home?.guarding.length ?? 0
  if (n) parts.push(`守候的 ${n} 个会停下，重新连上再继续。`)
  return parts.join("") || "断开后 Experience 会等眼镜重新连上再继续。"
}
export function forgetMessage(d: Glasses) {
  return d.unimported
    ? `眼镜上还有 ${d.unimported} 项没导入，忘记后就导不出来了。以后想用，要重新配对。`
    : "以后想用，要重新配对。"
}

type Row = {id: string; title: string; meta?: string; onPress(): void}

/** SETDevice / SETDeviceLite / P2DeviceOffline (+ P1DisconnectConfirm, P1ForgetConfirm). */
export function DevicePage({route}: {route: HubRoute}) {
  const h = useHub()
  const {devices, active, activeId, gateway} = useDevices()
  const home = useQuery("home", (s) => s.api.home())
  const rules = useQuery("interrupt-settings", (s) => s.api.interruptSettings())
  // 助手音色 shows only once the Hub offers packages (AIOS2_ASSISTANT_PACKAGES on).
  const assistant = useQuery("assistant-settings", (s) => s.api.assistantSettings())
  const [mic] = useSetting<string | undefined>(SETTINGS.preferred_mic.key)
  const [buttonEnabled] = useSetting<boolean | undefined>(SETTINGS.default_button_action_enabled.key)
  const [photoSize] = useSetting<string | undefined>(SETTINGS.button_photo_size.key)
  const [video] = useSetting<Partial<VideoSettings> | undefined>(SETTINGS.button_video_settings.key)
  const [minutes] = useSetting<number | undefined>(SETTINGS.button_max_recording_time.key)
  const wanted = route.name === "device" ? route.deviceId : undefined
  const device = devices.find((d) => d.id === wanted) ?? active
  if (!device)
    return (
      <View style={{flex: 1}}>
        <NavBack label="首页" onPress={h.nav.back} />
        <EmptyState title="还没连眼镜" body="连上眼镜之后，它的设置都在这里。" />
      </View>
    )
  const caps = new Set(device.capabilities)
  const online = device.phase === "connected"
  const current = device.id === activeId
  const reconnect = () => {
    if (device.standby) return gateway.select(device.id)
    if (device.linkReason === "meta-authorization") return openPairing(h)
    if (device.linkReason === "firmware-incompatible") {
      void h.overlay.alert({title: "请在 Meta AI 中更新眼镜", message: "更新完成后，返回 AIOS 会自动检查连接。", actions: [{label: "知道了", role: "strong", value: "ok"}]})
      return
    }
    gateway.reconnect(device.id)
  }
  // Rows with no real setting yet open the old device settings (under 开发者).
  const legacy = () => h.nav.push({name: "legacy"})
  const groups: {title?: string; rows: Row[]}[] = [
    {
      rows: [
        ...(device.profile === "aios.device.rayneo-x3-pro" && current && online
          ? [{id: "x3-audio-peer", title: "关联眼镜音频", meta: "选择官方配对的同一副眼镜", onPress: () => openX3AudioPairing(h)}] : []),
        ...(caps.has("camera")
          ? [{id: "camera-roll", title: "相机胶卷", meta: device.unimported ? `${device.unimported} 项没导入` : "都导进手机了", onPress: () => h.nav.push({name: "camera-roll"})}]
          : []),
        ...(device.storageLeftGb !== undefined ? [{id: "storage", title: "存储", meta: `眼镜上还剩 ${device.storageLeftGb} GB`, onPress: legacy}] : []),
      ],
    },
    {
      title: "它怎么跟你说话",
      rows: [
        ...(caps.has("display") ? [{id: "display", title: "显示", meta: "亮度、字号", onPress: legacy}] : []),
        ...(caps.has("speaker") ? [{id: "sound", title: "声音", meta: soundMeta(mic), onPress: () => h.nav.push({name: "device-settings", section: "sound"})}] : []),
        ...(assistant.data?.enabled
          ? [{id: "assistant-voice", title: "助手音色", meta: assistantVoiceMeta(assistant.data), onPress: () => h.nav.push({name: "assistant-voice"})}]
          : []),
        {id: "interrupt", title: "什么时候可以打断你", meta: `开会时闭嘴 · ${rules.data?.rules.length ?? 3} 条规则`, onPress: () => h.nav.push({name: "interrupt"})},
        {id: "language", title: "语言", meta: languageLabel(getLocales()[0]?.languageTag), onPress: () => h.nav.push({name: "device-settings", section: "language"})},
      ],
    },
    {
      title: "你怎么跟它说话",
      rows: caps.has("camera")
        ? [
            {id: "gesture", title: "手势和按键", meta: gestureMeta(buttonEnabled), onPress: () => h.nav.push({name: "device-settings", section: "gesture"})},
            {id: "capture", title: "拍照与录像", meta: captureMeta(photoSize, video, minutes), onPress: () => h.nav.push({name: "device-settings", section: "capture"})},
          ]
        : [],
    },
    // Who installs firmware comes from the adapter's aios.ota capability, not from the maker.
    {rows: [{id: "firmware", title: "固件更新", meta: device.firmwareUpdate === "companion" ? `请在 ${companionApp(device.profile)} 中检查更新` : `${device.firmware ?? "—"} · 已是最新`, onPress: () => h.nav.push({name: "firmware"})}]},
  ]
  return (
    <View style={{flex: 1}}>
      <NavBack label="首页" onPress={h.nav.back} />
      <Page>
        {!online && (
          <Text style={{paddingHorizontal: 4, paddingBottom: 12, fontSize: 12, lineHeight: 19, color: c.weak}}>
            眼镜没连上，下面的设置先存在手机里，连上后同步过去。
          </Text>
        )}
        <Head device={device} onReconnect={reconnect} />
        <View style={{height: 16}} />
        {groups
          .filter((g) => g.rows.length)
          .map((g, gi) => (
            <View key={gi} style={{marginBottom: 14}}>
              {g.title && (
                <Text accessibilityRole="header" style={[hubType.section, {color: c.weak, paddingHorizontal: 4, paddingBottom: 8}]}>
                  {g.title}
                </Text>
              )}
              <Card radius={hub.radius.tile}>
                {g.rows.map((r, i) => (
                  <ListRow
                    key={r.id}
                    testID={`${r.id}-row`}
                    title={r.title}
                    meta={r.meta}
                    pad={[12, 14]}
                    last={i === g.rows.length - 1}
                    onPress={r.onPress}
                  />
                ))}
              </Card>
            </View>
          ))}
        <Card radius={hub.radius.tile}>
          {!current && online && (
            <ListRow
              testID="select"
              title="换成这副眼镜"
              right={null}
              pad={[12, 14]}
              onPress={() => gateway.select(device.id)}
            />
          )}
          {online && (
            <ListRow
              testID="disconnect"
              title="断开连接"
              right={null}
              pad={[12, 14]}
              onPress={() => void confirmDisconnect(h, gateway, device, home.data)}
            />
          )}
          <ListRow
            testID="forget"
            title="忘记这副眼镜"
            titleStyle={{color: c.red}}
            right={null}
            pad={[12, 14]}
            last
            onPress={() => void confirmForget(h, gateway, device)}
          />
        </Card>
      </Page>
    </View>
  )
}

async function confirmDisconnect(h: Hub, gateway: DeviceGateway, device: Glasses, home: Home | undefined) {
  const v = await h.overlay.alert({
    title: `断开 ${device.name}？`,
    message: disconnectMessage(home),
    actions: [
      {label: "取消", role: "cancel", value: "cancel"},
      {label: "断开", role: "strong", value: "disconnect"},
    ],
  })
  if (v === "disconnect") gateway.disconnect(device.id)
}
async function confirmForget(h: Hub, gateway: DeviceGateway, device: Glasses) {
  const v = await h.overlay.alert({
    title: `忘记 ${device.name}？`,
    message: forgetMessage(device),
    actions: [
      {label: "取消", role: "cancel", value: "cancel"},
      {label: "忘记", role: "danger", value: "forget"},
    ],
  })
  if (v !== "forget") return
  gateway.forget(device.id)
  h.nav.back()
}

function Head({device, onReconnect}: {device: Glasses; onReconnect(): void}) {
  const on = device.phase === "connected"
  const batteryLow = on && ["low", "critical"].includes(batterySeverity(device.battery, device.charging))
  const dim = useRef(new Animated.Value(on ? 0 : 1)).current
  useEffect(() => {
    timing(dim, on ? 0 : 1, duration.slow).start()
  }, [on, dim])
  const footer =
    device.phase === "reconnecting" ? (
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        <BreathingDot />
        <Text style={{fontSize: 14, color: c.sec}}>{device.switching ? "正在连接" : "正在重新连接"}</Text>
      </View>
    ) : !on ? (
      <Press testID="reconnect" accessibilityRole="button" onPress={onReconnect} hitSlop={8}>
        <Text style={{fontSize: 14, fontWeight: "500", color: c.accent}}>{device.standby ? "换成这副眼镜" : device.linkReason === "meta-authorization" ? "去 Meta AI 授权" : device.linkReason === "meta-unavailable" ? "重新检查" : device.linkReason === "firmware-incompatible" ? "去 Meta AI 更新" : device.phase === "failed" ? "再试一次" : "重新连接"}</Text>
      </Press>
    ) : null
  return (
    <Card>
      <View style={{height: 104, backgroundColor: c.white, alignItems: "center", justifyContent: "center", overflow: "hidden"}}>
        {glassesHasArtwork(device.name, device.profile) ? (
          <FadingGlassesArtwork width={248} name={device.name} profile={device.profile} dim={dim} />
        ) : (
          <Animated.View style={{opacity: dim.interpolate({inputRange: [0, 1], outputRange: [1, 0.45]})}}>
            <Text style={{fontSize: 17, color: c.sec}}>{device.name}</Text>
          </Animated.View>
        )}
      </View>
      <View style={{paddingVertical: 12, paddingHorizontal: 16}}>
        <Text accessibilityRole="header" style={{fontSize: 18, fontWeight: "600", letterSpacing: -0.36, lineHeight: 24, color: c.ink}}>
          {device.name}
        </Text>
        <View style={{flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3}}>
          {batteryLow && <BatteryWarning size={13} color={c.red} accessibilityLabel="低电量" />}
          <Text testID="device-status" style={[hubType.meta, numeric, {color: batteryLow ? c.red : c.sec, flexShrink: 1}]}>{deviceLine(device)}</Text>
        </View>
      </View>
      {footer && (
        <View style={{paddingHorizontal: 16, paddingBottom: 13}}>
          <View style={{borderTopWidth: hub.size.hairline, borderTopColor: c.line, paddingTop: 11}}>
            {device.phase === "failed" && (
              <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, marginBottom: 9}}>
                {device.linkReason === "meta-unavailable"
                  ? "Meta AI 里眼镜仍未连接。先在 Meta AI 连上眼镜，再回这里重试。"
                  : "这次没连上。确认眼镜已开机、靠近手机，再试一次。"}
              </Text>
            )}
            {device.phase === "battery" && (
              <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, marginBottom: 9}}>放回充电盒，充上电会自己连回来。</Text>
            )}
            {device.phase === "in-case" && (
              <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, marginBottom: 9}}>盒盖合着时不连接，打开盒盖或拿出眼镜会自己连回来。</Text>
            )}
            {footer}
          </View>
        </View>
      )}
    </Card>
  )
}
