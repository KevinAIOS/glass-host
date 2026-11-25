import React, {useSyncExternalStore} from "react"
import {Pressable, Text, View} from "react-native"
import {Avatar, Card, Chevron, Gap, ListRow, NavBack, Page} from "../../components/primitives"
import {callNameInitial, maskAccountPhone} from "../../data/call-name"
import {developerEnabled, subscribeDevFlags} from "../../data/dev-flags"
import {archivo, hub, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {useAccountView} from "../AccountAvatar"
import {buildInfo} from "./About"
import {openCallNameSheet} from "./CallNameSheet"
import {gatewayStatus} from "./Gateway"

import {usePauseControl} from "../../components/AiosPauseNotice"

const c = hub.color
/** Back label: the page the avatar was tapped on. */
const backLabel: Partial<Record<HubRoute["name"], string>> = {home: "首页", apps: "Apps", assets: "Assets", market: "Market"}

/** The Gateway's connection, read from the Host controller (loaded lazily: it pulls native voice in). */
function useGatewayLine() {
  const runtime = React.useMemo(() => {
    try {
      return (require("../../runtime-host") as typeof import("../../runtime-host")).runtimeWorkbench
    } catch {
      return undefined
    }
  }, [])
  const state = useSyncExternalStore(
    runtime?.subscribe ?? (() => () => {}),
    runtime?.getSnapshot ?? (() => undefined),
    runtime?.getSnapshot ?? (() => undefined),
  )
  return state ? gatewayStatus(state.connection, state.label, state.error).title : "还没配对"
}

/** SETAccount · 账号 (+ P2Logout). 开发者 sits quietly at the end, only once unlocked (关于 → 点 7 下版本号). */
export function Account({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const pause = usePauseControl()
  const account = useAccountView()
  const stack = h.nav.state.stacks[h.nav.state.tab]
  const prev = stack.at(-2)
  // 账号页读 /auth/me: the optional 称呼 and the masked phone number. No email, no photo.
  const callName = account.view?.callName ?? null
  const phone = account.view?.phone
  const developer = useSyncExternalStore(subscribeDevFlags, developerEnabled, developerEnabled)
  const gateway = useGatewayLine()
  const info = buildInfo()
  const signOut = async () => {
    const v = await h.overlay.alert({
      title: "退出登录？",
      message: "眼镜会断开，Experience 都会停下。你的产出存在账号里，重新登录就都回来。",
      actions: [
        {label: "取消", role: "cancel", value: "cancel"},
        {label: "退出", role: "danger", value: "sign-out"},
      ],
    })
    if (v === "sign-out") h.nav.signOut()
  }
  return (
    <View style={{flex: 1}}>
      <NavBack label={(prev && backLabel[prev.name]) ?? "首页"} onPress={h.nav.back} />
      <Page>
        <Pressable
          testID="call-name-row"
          accessibilityRole="button"
          accessibilityLabel={callName ? `称呼：${callName}，点一下修改` : "未设置称呼，点一下设置"}
          onPress={() => openCallNameSheet(h, callName)}
          style={{paddingTop: 10, paddingBottom: 22, flexDirection: "row", alignItems: "center", gap: 14}}>
          <Avatar letter={callNameInitial(callName)} size={58} />
          <View style={{flex: 1, minWidth: 0}}>
            <Text
              testID="account-name"
              accessibilityRole="header"
              numberOfLines={1}
              style={{fontSize: 22, fontWeight: "600", letterSpacing: -0.53, lineHeight: 28, color: callName ? c.ink : c.weak}}>
              {callName ?? "未设置称呼"}
            </Text>
            <Text testID="account-phone" style={[numeric, archivo(400), {marginTop: 3, fontSize: 13, color: c.weak}]}>
              {phone ? maskAccountPhone(phone) : account.error ? "读不到账号，稍后再试" : " "}
            </Text>
          </View>
          {/* Lines up with the chevrons of the cards below (their rows are padded 14). */}
          <View style={{marginRight: 14}}>
            <Chevron />
          </View>
        </Pressable>
        <Card radius={hub.radius.tile}>
          <ListRow testID="privacy-row" title="隐私" meta="谁在用麦克风、位置、摄像头" pad={[12, 14]} onPress={() => h.nav.push({name: "privacy"})} />
          <ListRow testID="privacy-policy-row" title="隐私政策" meta="收集什么、放在哪、怎么删" pad={[12, 14]} last onPress={() => h.nav.push({name: "privacy-policy"})} />
        </Card>
        <Gap h={16} />
        <Card radius={hub.radius.tile}>
          <ListRow testID="gateway-row" title="Gateway" meta={gateway} pad={[12, 14]} last onPress={() => h.nav.push({name: "gateway"})} />
        </Card>
        <Gap h={16} />
        <Card radius={hub.radius.tile}>
          <ListRow testID="help-row" title="帮助" meta="配对、听不到、断开、卸载" pad={[12, 14]} onPress={() => h.nav.push({name: "help"})} />
          <ListRow testID="about-row" title="关于" meta={`${info.version} · ${info.channel}`} pad={[12, 14]} last onPress={() => h.nav.push({name: "about"})} />
        </Card>
        <Gap h={16} />
        <Card radius={hub.radius.tile}>
          {pause.state.paused && <ListRow testID="aios-resume-connection" title={pause.state.phase === "paused" ? pause.copy.aiosResumeConnection : pause.state.phase === "pause_failed" ? pause.copy.aiosRetryPause : pause.label} meta={pause.failed ? pause.copy.failed : undefined} titleStyle={{color: c.ink, fontWeight: "600"}} right={null} pad={[12, 14]} onPress={pause.actionable ? pause.act : undefined} />}
          <ListRow testID="sign-out" title="退出登录" titleStyle={{color: c.red}} right={null} pad={[12, 14]} last onPress={() => void signOut()} />
        </Card>
        {developer && (
          <>
            <Gap h={28} />
            <Card radius={hub.radius.tile}>
              <ListRow
                testID="developer-tools-row"
                title="开发者"
                titleStyle={{color: c.weak}}
                pad={[12, 14]}
                last
                onPress={() => h.nav.push({name: "developer-tools"})}
              />
            </Card>
          </>
        )}
      </Page>
    </View>
  )
}
