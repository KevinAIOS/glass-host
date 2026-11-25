import {controller, attachHostServices, ensureHostServices} from "../host-services"
import {isAiosPaused} from "../aios-run-state"
import React, {useEffect, useReducer, useRef, useState, useSyncExternalStore} from "react"
import {
  Alert,
  AppState,
  BackHandler,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  Text,
  View,
} from "react-native"
import {SafeAreaView} from "react-native-safe-area-context"
import {getLocales} from "expo-localization"
import {
  Glasses,
  ArrowLeft,
  Plus,
  Camera,
  Video,
  Mic,
  Image as ImageIcon,
  Grid2X2,
  Settings,
  ShieldCheck,
  Wifi,
  ChevronRight,
  Download,
  CircleHelp,
  Radio,
  Code,
  Monitor,
  CheckCircle2,
  MessageCircle,
} from "lucide-react-native"
import {RuntimeWorkbench, type WorkbenchScreen} from "../RuntimeWorkbench"
import {StorePanel} from "../StorePanel"
import {NativeAppPanel} from "../NativeAppPanel"
import {sideloadToken} from "../sideload"
import {DevicePanel, type DeviceSection} from "../DevicePanel"
import {ConversationPanel} from "./settings/ConversationPanel"
import {OtaPanel} from "../OtaPanel"
import {hostOta} from "../ota-host"
import {MiniappPanel} from "../MiniappPanel"
import {GalleryScreen} from "../GalleryScreen"
import {GlassesArtwork} from "../GlassesArtwork"
import {simulateFocusedInput} from "../miniapps"
import {en, zh} from "../copy"
import {dark} from "../theme"
import {hostPlatform, allowDeviceAccess, refreshDeviceAccess} from "../platform"
import {Action, Body, Footnote, Group, Heading, Row, Title, usePalette} from "../ui"
import {currentRoute, initialNavigation, navigate, tabRoots, type HostRoute, type HostTab} from "../navigation"

const copy = getLocales()[0]?.languageCode === "zh" ? zh : en
const t = (cn: string, english: string) => (copy === zh ? cn : english)
export {controller} from "../host-services"
const titles: Record<HostRoute, string> = {
  "workbench": t("AIOS", "AIOS"),
  "conversation": t("对话", "Conversation"),
  "sessions": t("所有会话", "Conversations"),
  "running": t("正在运行", "Running tasks"),
  "experiences": "Experience",
  "runtime-permissions": t("权限与数据", "Permissions & data"),
  "connector": t("连接 AIOS", "Connect AIOS"),
  "home": t("眼镜", "Glasses"),
  "gallery": t("相册", "Gallery"),
  "apps": t("应用", "Apps"),
  "settings": t("设置", "Settings"),
  "devices": t("添加眼镜", "Add glasses"),
  "prepare": t("准备连接", "Get ready"),
  "scan": t("附近的眼镜", "Nearby glasses"),
  "paired": t("眼镜已添加", "Glasses added"),
  "device": t("我的眼镜", "My glasses"),
  "camera": t("拍照", "Camera"),
  "video": t("录像", "Video"),
  "audio": t("音频", "Audio"),
  "firmware": t("固件与更新", "Firmware & updates"),
  "network": t("眼镜网络", "Glasses network"),
  "stream": t("直播", "Live stream"),
  "display": t("显示与指示灯", "Display & indicator"),
  "advanced": t("设备高级设置", "Advanced device settings"),
  "developer": t("开发者", "Developer"),
  "diagnostics": t("连接记录与诊断", "Connection & diagnostics"),
  "help": t("帮助与恢复", "Help & recovery"),
  "privacy": t("隐私与权限", "Privacy & permissions"),
  "services": t("服务与账号", "Services & accounts"),
  "store": t("发现应用", "Discover apps"),
  "install": t("安装应用", "Install app"),
  "local-app": t("应用详情", "App details"),
  "native-app": t("应用详情", "App details"),
  "simulator": t("模拟交互", "Simulated interaction"),
}
const tabs: {id: HostTab; Icon: typeof Glasses}[] = [
  {id: "glasses", Icon: Glasses},
  {id: "workbench", Icon: MessageCircle},
  {id: "gallery", Icon: ImageIcon},
  {id: "apps", Icon: Grid2X2},
  {id: "settings", Icon: Settings},
]
const deviceSections = new Set<HostRoute>([
  "camera",
  "video",
  "audio",
  "network",
  "stream",
  "display",
  "advanced",
  "diagnostics",
  "privacy",
  "gallery",
])
type SearchProfile = "aios.device.camera-audio-reference" | "aios.device.meta-rayban" | "aios.device.simulator"

/**
 * Host services that must run whatever screen is showing: media delivery, the
 * runtime device bridge, the glasses controller, local miniapps, OTA shutdown,
 * sideload links and foreground refresh. Moved out of the old Host screen
 * unchanged so the new AIOS Hub shell can own them.
 */
export type HostServices = {
  battery: number | null
  charging: boolean | null
  permissionError: string
  setPermissionError(value: string): void
  sideload: string | null
  setSideload(value: string | null): void
  /** Set when a sideload link arrives; the Hub opens the legacy install page. */
  sideloadRequested: number
}
export function useHostServices(): HostServices {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [permissionError, setPermissionError] = useState("")
  const [sideload, setSideload] = useState<string | null>(null)
  const [sideloadRequested, setSideloadRequested] = useState(0)
  const [battery, setBattery] = useState<number | null>(null)
  const [charging, setCharging] = useState<boolean | null>(null)
  useEffect(() => {
    if (Platform.OS === "android") {
      ensureHostServices()
      return
    }
    return attachHostServices()
  }, [])
  useEffect(() => {
    return hostPlatform.onEvent((event) => {
      if (event.name === "aios.status.snapshot") {
        setBattery(event.payload.battery_percent ?? null)
        setCharging(event.payload.charging ?? null)
      }
    })
  }, [])
  useEffect(() => {
    setBattery(null)
    setCharging(null)
    if (state.device) void hostPlatform.execute("aios.status.inspect", {}).catch(() => {})
  }, [state.device?.id])
  useEffect(() => {
    let active = true
    const receive = (url: string | null) => {
      const token = sideloadToken(url)
      if (active && token) {
        setSideloadRequested((n) => n + 1)
        setSideload(token)
      }
    }
    const sub = Linking.addEventListener("url", ({url}) => receive(url))
    void Linking.getInitialURL()
      .then(receive)
      .catch(() => {})
    return () => {
      active = false
      sub.remove()
    }
  }, [])
  useEffect(() => {
    const sub = AppState.addEventListener("change", (value) => {
      if (value === "active" && !isAiosPaused())
        void refreshDeviceAccess()
          .then(() => {if (!isAiosPaused()) return hostPlatform.foreground(); return undefined})
          .catch(() => setPermissionError(copy.permissions))
    })
    return () => sub.remove()
  }, [])
  return {battery, charging, permissionError, setPermissionError, sideload, setSideload, sideloadRequested}
}

/**
 * The previous Host UI (glasses, AIOS 对话, gallery, apps, settings), kept whole
 * under 账号 → 开发者 → 设备与诊断（旧版）. Its services now run from
 * useHostServices() at the app root.
 */
export function LegacyHost({services, startAt}: {services: HostServices; startAt?: HostTab}) {
  const p = usePalette()
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const otaState = useSyncExternalStore(hostOta.subscribe, hostOta.getSnapshot)
  const otaActive = otaState.phase === "installing"
  // The standalone Host owns this navigation boundary; upstream router startup
  // includes account/Engine screens that are not part of the independent Host.
  const [nav, dispatch] = useReducer(navigate, undefined, () => {
    const initial = initialNavigation()
    return startAt ? navigate(initial, {type: "tab", tab: startAt}) : initial
  })
  const route = currentRoute(nav)
  const root = route === tabRoots[nav.tab]
  const showLargeTitle = root || ["devices", "prepare", "paired"].includes(route)
  const scroll = useRef<ScrollView>(null)
  const [profile, setProfile] = useState<SearchProfile>("aios.device.meta-rayban")
  const {battery, permissionError, setPermissionError, sideload, setSideload, sideloadRequested} = services
  const [selectedApp, setSelectedApp] = useState<string | undefined>()
  useEffect(() => {
    scroll.current?.scrollTo({y: 0, animated: false})
  }, [route])
  useEffect(() => {
    if (sideloadRequested) dispatch({type: "install"})
  }, [sideloadRequested])
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (navigate(nav, {type: "back"}) === nav) return false
      dispatch({type: "back"})
      return true
    })
    return () => sub.remove()
  }, [nav])
  const busy = state.phase !== "idle"
  const ready = controller.ready
  const simulated = state.device?.profile === "aios.device.simulator"
  const meta = state.device?.profile === "aios.device.meta-rayban"
  const status = !state.device
    ? copy.unpaired
    : state.connection.state === "disconnected"
    ? copy.disconnected
    : ready
    ? copy.connected
    : copy.notReady
  const push = (next: HostRoute) => dispatch({type: "push", route: next})
  const icon = (Icon: typeof Glasses) => (
    <Icon size={19} strokeWidth={1.8} color={p.primary} accessibilityElementsHidden />
  )
  const row = (next: HostRoute, Icon: typeof Glasses, subtitle?: string) => (
    <Row title={titles[next]} subtitle={subtitle} icon={icon(Icon)} onPress={() => push(next)} id={`open-${next}`} />
  )
  const search = async () => {
    setPermissionError("")
    if (profile !== "aios.device.simulator") {
      if (Platform.OS === "android") {
        const permissions =
          Number(Platform.Version) >= 31
            ? [PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN, PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]
            : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION]
        const grants = await PermissionsAndroid.requestMultiple(permissions)
        if (permissions.some((permission) => grants[permission] !== PermissionsAndroid.RESULTS.GRANTED)) {
          setPermissionError(copy.permissions)
          return
        }
      }
      await allowDeviceAccess()
    }
    push("scan")
    await controller.search(profile)
  }
  const choose = (next: SearchProfile) => {
    setProfile(next)
    push("prepare")
  }
  const stopConnection = () =>
    Alert.alert(
      copy.disconnect,
      t("当前眼镜任务会停止。之后可以重新连接。", "Current glasses tasks will stop. You can reconnect later."),
      [
        {text: copy.cancel, style: "cancel"},
        {
          text: copy.disconnect,
          style: "destructive",
          onPress: () => {
            void controller.disconnect()
          },
        },
      ],
    )
  const forget = () =>
    Alert.alert(copy.forgetTitle, copy.forgetBody, [
      {text: copy.cancel, style: "cancel"},
      {
        text: copy.forget,
        style: "destructive",
        onPress: () => {
          void controller.forget()
        },
      },
    ])
  return (
    <SafeAreaView style={{flex: 1, backgroundColor: p.surface}}>
      <StatusBar barStyle={p === dark ? "light-content" : "dark-content"} />
      <View
        style={{
          minHeight: 52,
          paddingHorizontal: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}>
        {root ? (
          <Text style={{color: p.ink, fontSize: 20, fontWeight: "700", paddingHorizontal: 8}}>AIOS</Text>
        ) : (
          <Pressable
            testID="back"
            accessibilityRole="button"
            accessibilityLabel={copy.back}
            onPress={() => dispatch({type: "back"})}
            style={{minWidth: 48, minHeight: 48, justifyContent: "center"}}>
            <ArrowLeft color={p.primary} size={24} />
          </Pressable>
        )}
        {!root && !showLargeTitle && (
          <Text numberOfLines={1} style={{fontSize: 16, fontWeight: "600", color: p.ink, flex: 1, textAlign: "center"}}>
            {titles[route]}
          </Text>
        )}
        {root && (route === "home" || route === "apps") ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={route === "home" ? copy.add : titles.install}
            testID={route === "home" ? "add-device" : "install-app"}
            disabled={otaActive || busy}
            onPress={() => (route === "home" ? push("devices") : dispatch({type: "install"}))}
            style={{minWidth: 48, minHeight: 48, alignItems: "center", justifyContent: "center"}}>
            <Plus color={p.primary} size={24} />
          </Pressable>
        ) : (
          <View style={{width: 48}} />
        )}
      </View>
      {route === "conversation" && <ConversationPanel />}
      <ScrollView
        style={route === "conversation" ? {display: "none"} : undefined}
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          padding: 20,
          paddingTop: 8,
          paddingBottom: 32,
          width: "100%",
          maxWidth: 620,
          alignSelf: "center",
        }}>
        {showLargeTitle && <Title>{titles[route]}</Title>}
        {!!(state.error || permissionError) && (
          <View style={{marginBottom: 16}}>
            <Text
              testID="host-error"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{color: p.error, fontSize: 16, lineHeight: 24}}>
              {state.error || permissionError}
            </Text>
          </View>
        )}
        {busy && <Body>{copy[state.phase as Exclude<typeof state.phase, "idle">]}</Body>}
        {(["workbench", "sessions", "running", "experiences", "runtime-permissions", "connector"] as HostRoute[]).includes(route) && <RuntimeWorkbench screen={route as WorkbenchScreen} open={push} />}
        {route === "home" && (
          <>
            <View
              style={{
                backgroundColor: p.panel,
                borderRadius: 24,
                padding: 24,
                marginBottom: 20,
                alignItems: "center",
                gap: 8,
              }}>
              <GlassesArtwork />
              <Text style={{fontSize: 24, lineHeight: 32, fontWeight: "600", color: p.ink, textAlign: "center"}}>
                {state.device ? (simulated ? copy.simulator : state.device.name) : copy.title}
              </Text>
              <Text
                testID="device-status"
                accessibilityLiveRegion="polite"
                style={{fontSize: 14, lineHeight: 22, color: ready ? p.success : p.muted}}>
                {status}
                {ready && battery !== null ? ` · ${battery}%` : ""}
              </Text>
              {!state.device && <Body>{copy.intro}</Body>}
            </View>
            {!state.device ? (
              <Action
                label={copy.add}
                id="connect-first-device"
                onPress={() => push("devices")}
                disabled={busy || otaActive}
              />
            ) : (
              <>
                {state.connection.state === "disconnected" && (
                  <Action
                    label={copy.reconnect}
                    id="reconnect"
                    busy={busy}
                    onPress={() => {
                      void controller.reconnect()
                    }}
                  />
                )}
                <View style={{flexDirection: "row", gap: 10, marginBottom: 24}}>
                  {(
                    [
                      {next: "camera", Icon: Camera},
                      {next: "video", Icon: Video},
                      {next: "audio", Icon: Mic},
                    ] as const
                  ).map(({next, Icon}) => (
                    <Pressable
                      key={next}
                      testID={`quick-${next}`}
                      accessibilityRole="button"
                      accessibilityLabel={titles[next]}
                      onPress={() => push(next)}
                      style={({pressed}) => ({
                        flex: 1,
                        minHeight: 94,
                        padding: 12,
                        borderRadius: 18,
                        backgroundColor: p.panel,
                        gap: 10,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: pressed ? 0.6 : 1,
                      })}>
                      <Icon color={p.primary} size={24} strokeWidth={1.7} />
                      <Text style={{fontSize: 14, lineHeight: 21, color: p.ink, textAlign: "center"}}>
                        {titles[next]}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Group>
                  {row("device", Glasses, t("连接、状态与设备设置", "Connection, status and device settings"))}
                  {row("firmware", Download)}
                </Group>
                {simulated && <Group>{row("simulator", Monitor)}</Group>}
              </>
            )}
            <Footnote>{copy.privacy}</Footnote>
          </>
        )}
        {route === "devices" && (
          <>
            <Body>{t("选择眼镜类型，按提示完成连接。", "Choose your glasses and follow the setup steps.")}</Body>
            <Heading>{t("支持的连接方式", "Connections")}</Heading>
            <Group>
              <Row
                title={copy.meta}
                subtitle={copy.metaHint}
                icon={icon(Glasses)}
                onPress={() => choose("aios.device.meta-rayban")}
                id="search-meta"
              />
              <Row
                title={copy.live}
                subtitle={copy.liveHint}
                icon={icon(Glasses)}
                onPress={() => choose("aios.device.camera-audio-reference")}
                id="search-live"
              />
            </Group>
            <Footnote>
              {t(
                "其他型号需要对应适配器，不能仅凭蓝牙配对确认兼容。",
                "Other models need a compatible adapter; Bluetooth pairing alone does not verify compatibility.",
              )}
            </Footnote>
            <Group>
              <Row
                title={copy.simulator}
                subtitle={copy.simulatorHint}
                onPress={() => choose("aios.device.simulator")}
                id="search-simulator"
              />
            </Group>
          </>
        )}
        {route === "prepare" && (
          <>
            <GlassesArtwork />
            <Heading>
              {profile === "aios.device.meta-rayban"
                ? copy.meta
                : profile === "aios.device.simulator"
                ? copy.simulator
                : copy.live}
            </Heading>
            <Body>
              {profile === "aios.device.meta-rayban"
                ? copy.metaHint
                : profile === "aios.device.simulator"
                ? copy.fixtureNote
                : copy.liveHint}
            </Body>
            <Footnote>
              {t(
                profile === "aios.device.simulator"
                  ? "使用模拟眼镜体验连接，不需要实体设备。"
                  : "搜索时会请求所需系统权限。请保持眼镜开机并靠近手机。",
                profile === "aios.device.simulator"
                  ? "Try connecting without physical glasses."
                  : "Search requests the required system permissions. Keep your glasses on and near the phone.",
              )}
            </Footnote>
            <Action
              label={copy.search}
              id="start-search"
              disabled={busy || otaActive}
              onPress={() => {
                void search().catch(() => setPermissionError(copy.failed))
              }}
            />
          </>
        )}
        {route === "scan" && (
          <>
            <Body>
              {state.searched && !state.candidates.length
                ? copy.noResults
                : t("选择你的眼镜。", "Select your glasses.")}
            </Body>
            <View style={{height: 20}} />
            <Group>
              {state.candidates.map((device) => (
                <Row
                  key={device.id}
                  id="pair-device"
                  title={device.name}
                  subtitle={copy.pair}
                  icon={icon(Glasses)}
                  disabled={busy || otaActive}
                  onPress={() => {
                    void controller.pair(device).then((ok) => {
                      if (ok) dispatch({type: "paired"})
                    })
                  }}
                />
              ))}
            </Group>
            <Action
              label={copy.search}
              secondary
              busy={busy}
              disabled={otaActive}
              onPress={() => {
                void search().catch(() => setPermissionError(copy.failed))
              }}
            />
          </>
        )}
        {route === "paired" && (
          <>
            <View style={{alignItems: "center", paddingVertical: 24}}>
              <CheckCircle2 size={48} color={ready ? p.success : p.muted} />
              <GlassesArtwork />
            </View>
            <Heading>{state.device?.name || titles.paired}</Heading>
            <Body>{status}</Body>
            <Action label={t("开始使用", "Continue")} onPress={() => dispatch({type: "back"})} />
          </>
        )}
        {route === "device" && (
          <>
            <Group>
              <Row title={t("名称", "Name")} value={state.device?.name || "—"} />
              <Row title={t("连接状态", "Connection")} value={status} />
              {battery !== null && <Row title={t("最近电量", "Last battery reading")} value={`${battery}%`} />}
            </Group>
            <Group>
              {row("audio", Mic)}
              {!meta && row("network", Wifi)}
              {!meta && row("display", Monitor)}
              {row("stream", Radio)}
              {row("firmware", Download)}
            </Group>
            <Group>{row("help", CircleHelp)}</Group>
            {state.device && (
              <>
                <Action
                  label={state.connection.state === "disconnected" ? copy.reconnect : copy.disconnect}
                  id={state.connection.state === "disconnected" ? "reconnect" : "disconnect"}
                  secondary
                  disabled={busy || otaActive}
                  onPress={
                    state.connection.state === "disconnected"
                      ? () => {
                          void controller.reconnect()
                        }
                      : stopConnection
                  }
                />
                <Action label={copy.forget} id="forget" destructive disabled={busy || otaActive} onPress={forget} />
              </>
            )}
          </>
        )}
        {route === "gallery" && <GalleryScreen />}
        {route === "apps" && (
          <>
            <Body>
              {t(
                "你的应用，使用你允许的眼镜能力和数据。",
                "Your apps use the glasses capabilities and data you allow.",
              )}
            </Body>
            <Heading>{t("已安装", "Installed")}</Heading>
            <MiniappPanel
              view="list"
              onSelect={(name) => {
                setSelectedApp(name)
                push("local-app")
              }}
            />
            <NativeAppPanel
              view="list"
              onSelect={(name) => {
                setSelectedApp(name)
                push("native-app")
              }}
            />
            <Group>{row("store", Grid2X2)}</Group>
          </>
        )}
        {route === "install" && <MiniappPanel view="install" sideload={sideload} consumed={() => setSideload(null)} />}
        {route === "local-app" && <MiniappPanel selected={selectedApp} />}
        {route === "native-app" && <NativeAppPanel selected={selectedApp} />}
        {(route === "services" || route === "store") && (
          <StorePanel view={route === "services" ? "services" : "store"} openServices={() => push("services")} />
        )}
        {route === "firmware" && <OtaPanel />}
        {route === "settings" && (
          <>
            <Group>
              {row("privacy", ShieldCheck)}
              {row("services", Radio)}
              {row("connector", MessageCircle)}
              {row("firmware", Download)}
            </Group>
            <Group>
              {row("help", CircleHelp)}
              {row("developer", Code)}
            </Group>
            <Group>
              <Row title={copy.about} id="licenses" onPress={() => Alert.alert(copy.about, copy.attribution)} />
            </Group>
            <Footnote>{copy.privacy}</Footnote>
          </>
        )}
        {route === "privacy" && (
          <>
            <Body>
              {t(
                "应用权限在每个应用的详情中管理。手机系统权限可以在系统设置中调整。",
                "Manage app permissions in each app’s details, and phone permissions in system settings.",
              )}
            </Body>
            <Heading>{t("系统权限", "System permissions")}</Heading>
            <Group>
              <Row
                title={t("打开系统设置", "Open system settings")}
                onPress={() => {
                  void Linking.openSettings().catch(() => setPermissionError(copy.failed))
                }}
              />
            </Group>
            <Heading>{t("设备授权", "Device access")}</Heading>
            <Body>
              {t(
                "撤销后会停止当前设备操作。下次使用时可重新授权。",
                "Revoking access stops current device operations. You can grant access again when needed.",
              )}
            </Body>
          </>
        )}
        {route === "help" && (
          <>
            <Group>
              <Row
                title={t("无法连接", "Connection help")}
                subtitle={t(
                  "确认眼镜开机、靠近手机，手机蓝牙已开启。Meta 眼镜需先在 Meta AI 中显示已连接。",
                  "Keep glasses on and nearby with phone Bluetooth enabled. Meta glasses must first appear connected in Meta AI.",
                )}
              />
              <Row
                title={t("拍不到照片", "Camera help")}
                subtitle={t(
                  "先确认设备连接，打开拍照页重试。持续失败时可使用拍照页的恢复入口，操作会先说明哪些任务将被中断。",
                  "Check the connection and retry in Camera. For repeated failures, use camera recovery; it explains which tasks will be interrupted.",
                )}
              />
            </Group>
            <Group>{row("diagnostics", CircleHelp)}</Group>
          </>
        )}
        {route === "developer" && (
          <>
            <Footnote>
              {t(
                "用于开发和诊断。高级控制可能中断正在使用设备的应用。",
                "Development and diagnostics. Advanced controls may interrupt apps using the device.",
              )}
            </Footnote>
            <Group>
              {row("advanced", Settings)}
              {row("diagnostics", Code)}
              {row("simulator", Monitor)}
              {row("install", Plus)}
              {row("services", Radio)}
            </Group>
            <MiniappPanel view="developer" />
          </>
        )}
        {route === "diagnostics" && (
          <>
            <Group>
              {state.events.length === 0 ? (
                <Row title={copy.noHistory} />
              ) : (
                state.events.map((event) => <Row key={event.id} title={event.text} />)
              )}
            </Group>
          </>
        )}
        {route === "simulator" && (
          <>
            <Body>{copy.fixtureNote}</Body>
            <Action
              label={copy.press}
              id="simulate-button"
              disabled={!ready || !simulated || otaActive}
              onPress={() => {
                if (!simulateFocusedInput()) void controller.simulateButton()
              }}
            />
            <Group>
              <Row title={copy.output} subtitle={state.output || copy.awaiting} id="simulator-output" />
            </Group>
          </>
        )}
        {deviceSections.has(route) && route !== "gallery" && !ready && route !== "privacy" && (
          <Footnote>{copy.connectFirst}</Footnote>
        )}
        {deviceSections.has(route) && otaActive && (
          <Body>
            {t("固件更新进行中，设备操作暂不可用。", "Device controls are unavailable during the firmware update.")}
          </Body>
        )}
        {/* One mounted controller retains capture IDs and release controls across tabs. */}
        <DevicePanel
          key="device-session-controls"
          section={deviceSections.has(route) ? (route as DeviceSection) : "diagnostics"}
          visible={deviceSections.has(route) && !otaActive && (!!state.device || route === "privacy")}
        />
      </ScrollView>
      <View
        style={{
          flexDirection: "row",
          backgroundColor: p.panel,
          borderTopWidth: 0.5,
          borderTopColor: p.line,
          paddingTop: 5,
        }}>
        {tabs.map(({id, Icon}) => (
          <Pressable
            key={id}
            testID={`tab-${id}`}
            accessibilityRole="tab"
            accessibilityLabel={titles[tabRoots[id]]}
            accessibilityState={{selected: nav.tab === id}}
            onPress={() => dispatch({type: "tab", tab: id})}
            style={{flex: 1, minHeight: 62, padding: 8, gap: 4, alignItems: "center", justifyContent: "center"}}>
            <Icon size={23} strokeWidth={nav.tab === id ? 2 : 1.7} color={nav.tab === id ? p.primary : p.muted} />
            <Text
              style={{
                fontSize: 11,
                lineHeight: 16,
                fontWeight: nav.tab === id ? "600" : "400",
                color: nav.tab === id ? p.primary : p.muted,
              }}>
              {titles[tabRoots[id]]}
            </Text>
          </Pressable>
        ))}
      </View>
    </SafeAreaView>
  )
}
