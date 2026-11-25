import {Action, Group, Row} from "./ui"
import {Grid2X2} from "lucide-react-native"
import React, {useEffect, useState, useSyncExternalStore} from "react"
import {Alert, AppState, Pressable, Switch, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {light, dark} from "./theme"
import {
  nativeApps,
  nativeAppStore,
  nativeAction,
  refreshNativeApps,
  NativeAppRow,
  setNativeAppPermission,
} from "./native-apps"
import {useDisplayStore} from "../../modules/engine/src/stores/display"

const chinese = getLocales()[0]?.languageCode === "zh"
const scopeLabels: Record<string, string> = chinese
  ? {
      DISPLAY: "显示内容",
      DEVICE_STATE: "设备状态与输入",
      MICROPHONE: "麦克风",
      CAMERA: "相机",
      LOCATION: "位置",
      READ_NOTIFICATIONS: "读取通知",
    }
  : {
      DISPLAY: "Display",
      DEVICE_STATE: "Device state and input",
      MICROPHONE: "Microphone",
      CAMERA: "Camera",
      LOCATION: "Location",
      READ_NOTIFICATIONS: "Read notifications",
    }
const states: Record<string, string> = chinese
  ? {
      ready: "运行中",
      connecting: "正在连接",
      attaching: "准备中",
      stopping: "正在停止",
      cleaning: "正在释放资源",
      cleanup_failed: "清理失败，请重试停止",
      stopped: "已停止",
      STOPPED: "已停止",
      DISABLED: "已禁用",
      APP_DIED: "应用已退出，可重新启动",
      BINDING_DIED: "连接已结束，可重新启动",
      BIND_FAILED: "无法连接应用。请先打开一次该应用，再重试启动。",
      PROTOCOL_INCOMPATIBLE: "协议版本不兼容",
      HANDSHAKE_FAILED: "身份验证或连接失败",
    }
  : {
      ready: "Running",
      connecting: "Connecting",
      attaching: "Preparing",
      stopping: "Stopping",
      cleaning: "Releasing resources",
      cleanup_failed: "Cleanup failed; retry Stop",
      stopped: "Stopped",
      STOPPED: "Stopped",
      DISABLED: "Disabled",
      APP_DIED: "App exited; start again",
      BINDING_DIED: "Disconnected; start again",
      BIND_FAILED: "Could not connect. Open the app once, then retry Start.",
      PROTOCOL_INCOMPATIBLE: "Incompatible protocol",
      HANDSHAKE_FAILED: "Identity or connection failed",
    }
export function NativeAppPanel({
  view = "manage",
  selected,
  onSelect,
}: {
  view?: "list" | "manage"
  selected?: string
  onSelect?(packageName: string): void
}) {
  const palette = useColorScheme() === "dark" ? dark : light
  const {rows, error} = useSyncExternalStore(nativeAppStore.subscribe, nativeAppStore.getSnapshot)
  const [busy, setBusy] = useState("")
  const display = useDisplayStore((s) => s.currentEvent)
  useEffect(() => {
    void refreshNativeApps().catch(() => {})
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshNativeApps().catch(() => {})
    })
    return () => sub.remove()
  }, [])
  const run = (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    void nativeAction(fn)
      .catch(() => {})
      .finally(() => setBusy(""))
  }
  const button = (id: string, label: string, fn: () => void, disabled = false) => (
    <Action key={id} id={id} label={label} onPress={fn} secondary disabled={disabled || !!busy} />
  )
  const enroll = (app: NativeAppRow) =>
    Alert.alert(
      chinese ? "允许应用连接 AIOS？" : "Allow this app to connect?",
      `${app.label}\n${app.packageName}\n${chinese ? "签名证书" : "Signing certificate"}: ${app.certificate}\n\n${
        chinese ? "连接后仍需逐项授予能力权限。" : "Grant capability permissions separately after connecting."
      }`,
      [
        {text: chinese ? "取消" : "Cancel", style: "cancel"},
        {
          text: chinese ? "允许连接" : "Allow connection",
          onPress: () => run(app.packageName, () => nativeApps.nativeAppEnable(app.packageName, app.certificate)),
        },
      ],
    )
  const layout = display?.layout
  const text =
    typeof layout?.text === "string"
      ? layout.text
      : Array.isArray(layout?.elements)
      ? layout.elements
          .map((e: {text?: unknown}) => (typeof e.text === "string" ? e.text : ""))
          .filter(Boolean)
          .join("\n")
      : ""
  return (
    <View style={{gap: view === "list" ? 4 : 20, paddingBottom: 12}}>
      {!!error && (
        <Text testID="native-error" accessibilityRole="alert" style={{color: palette.error, fontSize: 16}}>
          {error}
        </Text>
      )}
      {rows.length === 0 && (
        <Text style={{color: palette.muted, fontSize: 16}}>
          {chinese
            ? "尚未发现原生应用。安装支持 AIOS 的 APK 后刷新列表。"
            : "No native apps found. Install an AIOS-compatible APK, then refresh."}
        </Text>
      )}
      {view === "list" && (
        <Group>
          {rows.map((app) => (
            <Row
              key={app.packageName}
              title={app.label}
              id={`app-detail-${app.packageName}`}
              value={states[app.state] ?? app.state}
              icon={<Grid2X2 size={18} color={palette.primary} />}
              onPress={() => onSelect?.(app.packageName)}
            />
          ))}
        </Group>
      )}
      {view === "list" && (
        <Pressable
          testID="native-refresh"
          accessibilityRole="button"
          disabled={!!busy}
          onPress={() => run("refresh", refreshNativeApps)}
          style={{minHeight: 48, justifyContent: "center", paddingHorizontal: 16}}>
          <Text style={{fontSize: 13, lineHeight: 20, color: palette.primary}}>
            {chinese ? "查找手机上的应用" : "Find apps on this phone"}
          </Text>
        </Pressable>
      )}
      {view === "manage" &&
        rows
          .filter((app) => !selected || app.packageName === selected)
          .map((app) => (
            <View
              key={app.packageName}
              style={{gap: 12, padding: 18, borderRadius: 16, backgroundColor: palette.panel}}>
              <Text style={{fontSize: 22, fontWeight: "600", color: palette.ink}}>{app.label}</Text>
              <Text selectable style={{fontSize: 14, color: palette.muted}}>
                {app.packageName}
              </Text>
              <Text
                testID={`native-status-${app.packageName}`}
                accessibilityLiveRegion="polite"
                style={{fontSize: 16, color: app.state === "ready" ? palette.primary : palette.muted}}>
                {states[app.state] ?? app.state}
              </Text>
              {!app.enabled ? (
                button(`native-enable-${app.packageName}`, chinese ? "允许连接" : "Allow connection", () => enroll(app))
              ) : (
                <>
                  <View style={{flexDirection: "row", flexWrap: "wrap", gap: 8}}>
                    {button(
                      `native-start-${app.packageName}`,
                      chinese ? "启动" : "Start",
                      () => run(app.packageName, () => nativeApps.nativeAppStart(app.packageName)),
                      ["ready", "attaching", "connecting", "cleaning"].includes(app.state),
                    )}
                    {button(
                      `native-stop-${app.packageName}`,
                      chinese ? "停止" : "Stop",
                      () => run(app.packageName, () => nativeApps.nativeAppStop(app.packageName, false)),
                      !app.sessionId,
                    )}
                    {button(`native-disable-${app.packageName}`, chinese ? "禁用" : "Disable", () =>
                      run(app.packageName, () => nativeApps.nativeAppStop(app.packageName, true)),
                    )}
                  </View>
                  {app.permissions.map((permission) => (
                    <View key={permission} style={{flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48}}>
                      <Text style={{flex: 1, fontSize: 16, color: palette.ink}}>
                        {scopeLabels[permission] ?? permission}
                      </Text>
                      <Switch
                        style={{minWidth: 48, minHeight: 48}}
                        testID={`native-permission-${app.packageName}-${permission}`}
                        accessibilityLabel={scopeLabels[permission] ?? permission}
                        disabled={!!busy}
                        value={app.granted.includes(permission)}
                        trackColor={{true: palette.primary, false: palette.line}}
                        onValueChange={(allowed) =>
                          run(app.packageName, () => setNativeAppPermission(app.packageName, permission, allowed))
                        }
                      />
                    </View>
                  ))}
                </>
              )}
            </View>
          ))}
      {view === "manage" && !!text && (
        <View style={{gap: 8, paddingTop: 16, borderTopWidth: 1, borderColor: palette.line}}>
          <Text style={{fontSize: 16, color: palette.muted}}>
            {chinese ? "当前显示内容" : "Current display content"}
          </Text>
          <Text testID="native-presentation" style={{fontSize: 22, lineHeight: 30, color: palette.ink}}>
            {text}
          </Text>
        </View>
      )}
    </View>
  )
}
