import React, {useEffect, useRef, useState} from "react"
import {ActivityIndicator, Pressable, ScrollView, Switch, Text, View, type ViewStyle} from "react-native"
import Svg, {Circle} from "react-native-svg"
import type {OpenMiniapp} from "../../MiniappView"
import {BreathingDot, Page} from "../../components/primitives"
import {useDevices} from "../../data/device"
import type {SeedApp} from "../../data/seed"
import {useHubSource} from "../../data/source"
import {useQuery} from "../../data/store"
import {hub, hubType} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color

/**
 * APFull · 全屏运行态：屏幕是 App 自己的，只有退出是我们的。
 * 压在上面的三件事也归我们：使用中授权（EXAskPerm）、角上的「还在听」
 * （P1AppListening：实时 Experience 转后台继续工作，不出声不显示）、
 * 眼镜断了（P2AppDisconnected）。
 */
export function AppFull({route}: {route: HubRoute}) {
  const appId = route.name === "app-full" ? route.appId : ""
  const h = useHub()
  const apps = useQuery("apps", (s) => s.extras.apps())
  const home = useQuery("home", (s) => s.api.home())
  const {active, devices} = useDevices()
  const app = apps.data?.find((a) => a.id === appId)
  const source = useHubSource()
  const running = home.data?.happening[0]
  const offline = devices.length > 0 && active?.phase !== "connected"
  const asked = useRef(false)

  // 使用中授权：第一次用到位置这类东西时问一次，居中弹窗压在 App 上。
  useEffect(() => {
    if (source.config.kind === "http") return
    if (!app?.permissions?.length || asked.current) return
    asked.current = true
    const [name, why] = app.permissions[0]
    void h.overlay.alert({
      title: `「${app.name}」想用你的${name}`,
      message: why.endsWith("。") ? why : `${why}。`,
      actions: [
        {label: "不行", role: "cancel", value: "no"},
        {label: "可以", role: "primary", value: "yes"},
      ],
    })
  }, [app, h, source.config.kind])

  if (source.config.kind === "http") return <RealAppFull app={app} loading={apps.loading} close={h.nav.back} />

  return (
    <View testID="app-full" style={{flex: 1, backgroundColor: c.card}}>
      <Page contentContainerStyle={{paddingTop: 70, paddingBottom: 40}}>
        {/* The app draws its own screen; this stands in for it. */}
        <View style={{height: 150, borderRadius: hub.radius.tile, backgroundColor: c.fill2}} />
        <View style={{height: 20}} />
        <Block width="44%" height={18} />
        <View style={{height: 12}} />
        <Block width="70%" height={12} />
        <View style={{height: 18}} />
        {[0, 1, 2, 3].map((i) => (
          <View
            key={i}
            style={{
              flexDirection: "row",
              gap: 13,
              alignItems: "center",
              paddingVertical: 14,
              borderBottomWidth: hub.size.hairline,
              borderBottomColor: c.line,
            }}>
            <View style={{width: 56, height: 56, borderRadius: 12, backgroundColor: c.fill2}} />
            <View style={{flex: 1, gap: 9}}>
              <Block width="58%" height={14} />
              <Block width="34%" height={11} />
            </View>
            <View style={{width: 64, height: 30, borderRadius: hub.radius.pill, backgroundColor: c.fill2}} />
          </View>
        ))}
      </Page>
      {!!running && !offline && (
        <Pressable
          testID="still-listening"
          accessibilityRole="button"
          accessibilityLabel={`${running.name}还在听`}
          onPress={() => h.nav.push({name: "experience", slug: running.slug})}
          style={floating("left")}>
          <BreathingDot />
          <Text style={{fontSize: 12, fontWeight: "500", color: c.ink}}>{running.name}还在听</Text>
        </Pressable>
      )}
      {offline && (
        <View testID="app-offline" style={[floating("left"), {right: 14, paddingVertical: 10, flexDirection: "column", alignItems: "flex-start", gap: 2}]}>
          <View style={{flexDirection: "row", alignItems: "center", gap: 7}}>
            <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.weak}} />
            <Text style={[hubType.row, {fontWeight: "600", color: c.ink}]}>眼镜断开了</Text>
          </View>
          <Text style={[hubType.meta, {color: c.sec, paddingLeft: 14}]}>正在重新连接，这个 App 先停在这里</Text>
        </View>
      )}
      <Pressable
        testID="exit-app"
        accessibilityRole="button"
        accessibilityLabel="退出"
        onPress={h.nav.back}
        style={[floating("right"), {width: 34, paddingHorizontal: 0, justifyContent: "center"}]}>
        <Svg width={15} height={15} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={10} stroke="#3A3A3F" strokeWidth={1.6} fill="none" />
          <Circle cx={12} cy={12} r={3.4} fill="#3A3A3F" />
        </Svg>
      </Pressable>
    </View>
  )
}

function RealAppFull({app, loading, close: leave}: {app?: SeedApp; loading: boolean; close(): void}) {
  // These modules initialize the native miniapp engine. Load them only on the
  // real App screen so the prototype screens and their tests stay independent.
  const {MiniappView} = require("../../MiniappView") as typeof import("../../MiniappView")
  const miniapps = () => require("../../miniapps") as typeof import("../../miniapps")
  const [opened, setOpened] = useState<OpenMiniapp | null>(null)
  const [error, setError] = useState("")
  const packageName = app?.packageName
  const isMiniapp = !!packageName && app?.source !== "host"
  useEffect(() => {
    if (!isMiniapp) return
    let active = true
    setOpened(null)
    setError("")
    void miniapps().openLocalApp(packageName).then((bundle) => {
      if (active) setOpened(bundle)
    }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "App 没有打开，请重试。")
    })
    // 退出 App: whichever way this page goes away (退出, back, sign-out), the
    // App's background context is stopped, so it lets go of the microphone
    // and transcription instead of listening on behind the Hub.
    return () => {
      active = false
      void miniapps().closeLocalApp(packageName).catch((cause) => console.warn("AIOS_APP_EXIT_STOP_FAILED", {packageName, cause}))
    }
  }, [packageName, isMiniapp])
  const close = leave
  if (app?.source === "host" && app.packageName === "cloud.augmentos.notify") return <NotificationApp close={close} />
  if (app?.source === "host" && app.packageName === "local.aios.assistant") return <HostApp title="助手" description="对眼镜说「你好可乐」，就可以开始提问。助手已随 AIOS 开启。" close={close} />
  return (
    <View testID="app-full" style={{flex: 1, backgroundColor: hub.color.bg, paddingTop: 52}}>
      <Pressable testID="exit-app" accessibilityRole="button" onPress={close} style={{padding: 20}}><Text style={{color: c.accent}}>← Apps</Text></Pressable>
      {opened ? <MiniappView app={opened} close={close} /> : (
        <View style={{flex: 1, alignItems: "center", justifyContent: "center", padding: 24}}>
          {!error && loading ? <ActivityIndicator /> : !error && app?.packageName ? <ActivityIndicator /> : null}
          <Text accessibilityRole={error ? "alert" : undefined} style={{color: error ? c.red : c.sec, textAlign: "center", marginTop: 12}}>
            {error || (loading ? "正在载入 App…" : !app ? "这个 App 已经不在了" : !app.packageName ? "这款 App 暂时无法打开" : "正在打开 App…")}
          </Text>
        </View>
      )}
    </View>
  )
}

function HostApp({title, description, close}: {title: string; description: string; close(): void}) {
  return <View testID="app-full" style={{flex: 1, backgroundColor: hub.color.bg, paddingTop: 52}}>
    <Pressable testID="exit-app" accessibilityRole="button" onPress={close} style={{padding: 20}}><Text style={{color: c.accent}}>← Apps</Text></Pressable>
    <Text style={{fontSize: 30, fontWeight: "600", color: c.ink, marginHorizontal: 22, marginTop: 15}}>{title}</Text>
    <Text style={{fontSize: 16, lineHeight: 26, color: c.sec, marginHorizontal: 22, marginTop: 14}}>{description}</Text>
  </View>
}

function NotificationApp({close}: {close(): void}) {
  const {phoneNotifications} = require("../../../../modules/engine/src/facades/phoneNotifications") as typeof import("../../../../modules/engine/src/facades/phoneNotifications")
  const [apps, setApps] = useState<Array<{packageName: string; appName: string}>>([])
  const [blocked, setBlocked] = useState<string[]>(phoneNotifications.blocklist())
  const [permission, setPermission] = useState(false)
  useEffect(() => {
    let active = true
    void phoneNotifications.installedApps().then((rows) => { if (active) setApps(rows.sort((a, b) => a.appName.localeCompare(b.appName))) })
    void phoneNotifications.hasListenerPermission().then((value) => { if (active) setPermission(value) })
    return () => { active = false }
  }, [])
  const toggle = (packageName: string) => {
    const next = blocked.includes(packageName) ? blocked.filter((item) => item !== packageName) : [...blocked, packageName]
    setBlocked(next)
    void phoneNotifications.setBlocklist(next)
  }
  return <View testID="app-full" style={{flex: 1, backgroundColor: hub.color.bg, paddingTop: 52}}>
    <Pressable testID="exit-app" accessibilityRole="button" onPress={close} style={{padding: 20}}><Text style={{color: c.accent}}>← Apps</Text></Pressable>
    <ScrollView contentContainerStyle={{paddingHorizontal: 22, paddingBottom: 40}}>
      <Text style={{fontSize: 30, fontWeight: "600", color: c.ink}}>通知播报</Text>
      {!permission && <Pressable accessibilityRole="button" onPress={() => phoneNotifications.requestListenerPermission()} style={{paddingVertical: 18}}><Text style={{color: c.accent}}>去系统设置允许读取通知</Text></Pressable>}
      <Text style={{fontSize: 14, color: c.sec, marginTop: 12, marginBottom: 16}}>选择眼镜会播报哪些手机 App 的通知</Text>
      {apps.map((item) => <View key={item.packageName} style={{minHeight: 54, flexDirection: "row", alignItems: "center", borderBottomWidth: 0.5, borderBottomColor: c.line}}>
        <Text style={{flex: 1, fontSize: 15, color: c.ink}}>{item.appName}</Text>
        <Switch value={!blocked.includes(item.packageName)} onValueChange={() => toggle(item.packageName)} />
      </View>)}
    </ScrollView>
  </View>
}
const Block = ({width, height}: {width: `${number}%`; height: number}) => (
  <View style={{width, height, borderRadius: 8, backgroundColor: c.fill2}} />
)
const floating = (side: "left" | "right"): ViewStyle => ({
  position: "absolute",
  top: 60,
  [side]: 14,
  minHeight: 34,
  paddingHorizontal: 12,
  borderRadius: hub.radius.pill,
  backgroundColor: "rgba(255,255,255,0.86)",
  flexDirection: "row",
  alignItems: "center",
  gap: 7,
  shadowColor: "#000",
  shadowOpacity: 0.12,
  shadowRadius: 10,
  shadowOffset: {width: 0, height: 2},
  elevation: 6,
})
