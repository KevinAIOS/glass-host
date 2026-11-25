import React, {useMemo, useState} from "react"
import {Pressable, Text, View} from "react-native"
import Constants from "expo-constants"
import {Card, Gap, ListRow, NavBack, Note, Page} from "../../components/primitives"
import {developerUnlocked, subscribeDevFlags, UnlockTaps, UNLOCK_TAPS} from "../../data/dev-flags"
import {useHubSource} from "../../data/source"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import {useSyncExternalStore} from "react"

const c = hub.color
export const APP_NAME = "AIOS"

/** What this build is: version from app.json, the channel it was built for. */
export function buildInfo() {
  const version = Constants.expoConfig?.version ?? "0.0.0"
  const build =
    Constants.expoConfig?.android?.versionCode?.toString() ??
    Constants.expoConfig?.ios?.buildNumber ??
    undefined
  const configured = (process.env.EXPO_PUBLIC_AIOS_CHANNEL ?? "").trim()
  const debug = typeof __DEV__ !== "undefined" && __DEV__
  const channel = configured || (debug ? "开发版" : "正式版")
  return {version, build, channel}
}

/** 关于: the app, its version and channel, and where the policies are. Seven taps on the version open 开发者. */
export function About() {
  const h = useHub()
  const source = useHubSource()
  const info = useMemo(buildInfo, [])
  const taps = useMemo(() => new UnlockTaps(), [])
  const unlocked = useSyncExternalStore(subscribeDevFlags, developerUnlocked, developerUnlocked)
  const [left, setLeft] = useState<number | null>(null)
  const onVersion = () => {
    if (unlocked) return
    const remaining = taps.tap()
    if (remaining === 0) {
      setLeft(null)
      void h.overlay.alert({title: "开发者选项已打开", message: "账号页最下面多了一行「开发者」。", actions: [{label: "好", role: "strong"}]})
    } else setLeft(remaining <= UNLOCK_TAPS - 3 ? remaining : null)
  }
  return (
    <View style={{flex: 1}}>
      <NavBack label="账号" onPress={h.nav.back} />
      <Page>
        <View style={{alignItems: "center", paddingTop: 26, paddingBottom: 24}}>
          <View style={{width: 72, height: 72, borderRadius: hub.iconRadius(72), backgroundColor: c.ink, alignItems: "center", justifyContent: "center"}}>
            <Text style={{color: c.white, fontSize: 26, fontWeight: "700", letterSpacing: 1}}>{APP_NAME}</Text>
          </View>
          <Text accessibilityRole="header" style={[hubType.subTitle, {marginTop: 14, color: c.ink}]}>
            {APP_NAME}
          </Text>
          <Pressable testID="about-version" accessibilityRole="button" accessibilityLabel={`版本 ${info.version}`} onPress={onVersion} hitSlop={12}>
            <Text style={[hubType.meta, numeric, {marginTop: 4, color: c.weak}]}>
              版本 {info.version}
              {info.build ? ` (${info.build})` : ""} · {info.channel}
            </Text>
          </Pressable>
          {left !== null && <Text style={[hubType.meta, {marginTop: 6, color: c.weak}]}>再点 {left} 下打开开发者选项</Text>}
        </View>
        <Card radius={hub.radius.tile}>
          <ListRow title="版本" meta={info.version} right={null} pad={[12, 14]} />
          <ListRow title="渠道" meta={info.channel} right={null} pad={[12, 14]} />
          <ListRow
            title="后端"
            meta={source.config.kind === "http" ? source.config.baseUrl.replace(/^https?:\/\//, "") : "假数据"}
            right={null}
            pad={[12, 14]}
            last
          />
        </Card>
        <Gap h={16} />
        <Card radius={hub.radius.tile}>
          <ListRow testID="about-privacy-policy" title="隐私政策" pad={[12, 14]} onPress={() => h.nav.push({name: "privacy-policy"})} />
          <ListRow testID="about-help" title="帮助" pad={[12, 14]} last onPress={() => h.nav.push({name: "help"})} />
        </Card>
        <Gap h={18} />
        <Note style={{paddingHorizontal: 4}}>AIOS 是一副眼镜的操作系统。你看到的、听到的先到你手机上，再由你决定给谁。</Note>
      </Page>
    </View>
  )
}
