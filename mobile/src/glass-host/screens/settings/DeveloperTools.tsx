import React, {createContext, useContext, useState, useSyncExternalStore} from "react"
import {Text, TextInput, View} from "react-native"
import {Card, Chips, Gap, ListRow, NavBack, Note, Page, SectionLabel, HubSwitch} from "../../components/primitives"
import {setReducedMotionForTesting, useReducedMotion} from "../../components/motion"
import {deviceGateway, FakeDeviceGateway} from "../../data/device"
import {fakeDataAllowed, selfGateBypassed, setSelfGateBypass, subscribeDevFlags} from "../../data/dev-flags"
import {configureHubSource, useHubSource} from "../../data/source"
import type {Scenario} from "../../data/fake"
import {hub, hubType} from "../../theme"
import {useNav} from "../context"
import {LegacyHost, type HostServices} from "../LegacyHost"

/** Host services from the app root; absent in previews and tests. */
export const ServicesContext = createContext<HostServices | null>(null)
const c = hub.color
const scenarios: {id: Scenario; label: string}[] = [
  {id: "full", label: "设计稿（全）"},
  {id: "nearby", label: "眼镜在附近连不上"},
  {id: "no-glasses", label: "从没连过眼镜"},
  {id: "empty", label: "一个都没装"},
  {id: "lite-glasses", label: "戴的是 Lumen Air"},
  {id: "offline", label: "没网"},
]

/**
 * 账号 → 开发者. Where the code-only features live (Kevin's call): the AIOS 对话
 * workbench and the old device / diagnostics screens, plus the data-source
 * switch and the fake-data scenarios for walking the design's flows.
 */
export function DeveloperTools() {
  const nav = useNav()
  const source = useHubSource()
  const reduce = useReducedMotion()
  const selfBypass = useSyncExternalStore(subscribeDevFlags, selfGateBypassed, selfGateBypassed)
  const [url, setUrl] = useState(source.config.kind === "http" ? source.config.baseUrl : "http://127.0.0.1:8000")
  const gateway = deviceGateway()
  const fakeDevice = gateway instanceof FakeDeviceGateway ? gateway : undefined
  return (
    <View style={{flex: 1}}>
      <NavBack label="账号" onPress={nav.back} />
      <Page>
        <Text accessibilityRole="header" style={[hubType.subTitle, {color: c.ink, paddingHorizontal: 2, paddingBottom: 18}]}>
          开发者
        </Text>
        <SectionLabel title="测试版" />
        <Card radius={hub.radius.tile}>
          <ListRow
            testID="install-link-row"
            title="安装测试版"
            meta="粘贴或扫 Console 给的安装链接"
            onPress={() => nav.push({name: "install-link"})}
            pad={[11, 14]}
            last
          />
        </Card>
        <Gap h={24} />
        <SectionLabel title="会话与诊断" />
        <Card radius={hub.radius.tile}>
          <ListRow title="AIOS 对话" meta="和可乐聊天、守护提醒与每次用时" onPress={() => nav.push({name: "realtime-workbench"})} pad={[11, 14]} />
          <ListRow title="设备与诊断（旧版）" meta="拍照、录像、直播、网络、诊断、本地应用" onPress={() => nav.push({name: "legacy"})} pad={[11, 14]} last />
        </Card>
        <Gap h={24} />
        <SectionLabel title="数据来源" right={source.config.kind === "fake" ? "假数据" : "真实接口"} />
        <Card radius={hub.radius.tile} style={{padding: 14, gap: 10}}>
          {fakeDataAllowed() && (
            <Chips
              items={["假数据", "真实接口"]}
              active={source.config.kind === "fake" ? "假数据" : "真实接口"}
              onChange={(v) => configureHubSource(v === "假数据" ? {kind: "fake"} : {kind: "http", baseUrl: url})}
            />
          )}
          <TextInput
            testID="api-url"
            value={url}
            onChangeText={setUrl}
            onSubmitEditing={() => configureHubSource({kind: "http", baseUrl: url})}
            onBlur={() => source.config.kind === "http" && url !== source.config.baseUrl && configureHubSource({kind: "http", baseUrl: url})}
            autoCapitalize="none"
            autoCorrect={false}
            style={{fontSize: 15, color: c.ink, backgroundColor: c.bg, borderRadius: hub.radius.field, padding: 12}}
          />
          <Note>真实接口是默认。这里填的地址会记在手机上；假数据只是为了在没有后端时看设计稿。</Note>
        </Card>
        {source.fake && (
          <>
            <Gap h={24} />
            <SectionLabel title="假数据场景" />
            <Card radius={hub.radius.tile}>
              {scenarios.map((s, i) => (
                <ListRow
                  key={s.id}
                  title={s.label}
                  pad={[11, 14]}
                  last={i === scenarios.length - 1}
                  onPress={() => {
                    configureHubSource({kind: "fake", scenario: s.id})
                    if (fakeDevice)
                      fakeDevice.reset(s.id === "no-glasses" ? "none" : s.id === "nearby" ? "nearby" : s.id === "lite-glasses" ? "two" : "connected")
                  }}
                />
              ))}
            </Card>
          </>
        )}
        {fakeDevice && (
          <>
            <Gap h={24} />
            <SectionLabel title="模拟眼镜" />
            <Card radius={hub.radius.tile}>
              <ListRow title="眼镜断开（就在附近）" pad={[11, 14]} onPress={() => fakeDevice.drop("nearby")} />
              <ListRow title="眼镜断开（不在附近）" pad={[11, 14]} onPress={() => fakeDevice.drop("away")} />
              <ListRow title="眼镜没电了" pad={[11, 14]} onPress={() => fakeDevice.drop("battery")} />
              <ListRow
                title="下次重连失败"
                pad={[11, 14]}
                right={<HubSwitch label="下次重连失败" value={!!fakeDevice.snapshot().failNextReconnect} onChange={(v) => fakeDevice.setFailNextReconnect(v)} />}
              />
              <ListRow
                title="下次配对"
                pad={[11, 14]}
                last
                right={
                  <Text style={{fontSize: 13, color: c.weak}} onPress={() => {
                    const order = ["found", "not-found", "low-battery", "third-party"] as const
                    fakeDevice.nextSearch = order[(order.indexOf(fakeDevice.nextSearch) + 1) % order.length]
                  }}>
                    {fakeDevice.nextSearch}
                  </Text>
                }
              />
            </Card>
          </>
        )}
        <Gap h={24} />
        <SectionLabel title="测试" right={selfBypass ? "已打开" : undefined} />
        <Card radius={hub.radius.tile}>
          <ListRow
            title="测试模式：不按音量判断是不是本人"
            meta="冒烟测试用电脑外放说话时打开"
            pad={[11, 14]}
            last
            right={<HubSwitch label="测试模式：不按音量判断是不是本人" value={selfBypass} onChange={setSelfGateBypass} />}
          />
        </Card>
        {selfBypass && <Note style={{color: c.red, paddingTop: 8}}>测试模式开着：所有说话都当成你本人说的。测完记得关掉。</Note>}
        <Gap h={24} />
        <SectionLabel title="动效" />
        <Card radius={hub.radius.tile}>
          <ListRow
            title="按「减少动态效果」预览"
            meta="正式跟随系统设置"
            pad={[11, 14]}
            last
            right={<HubSwitch label="减少动态效果" value={reduce} onChange={setReducedMotionForTesting} />}
          />
        </Card>
      </Page>
    </View>
  )
}

export function LegacyPage() {
  const nav = useNav()
  const services = useContext(ServicesContext)
  return (
    <View style={{flex: 1, backgroundColor: c.bg}}>
      <NavBack label="开发者" onPress={nav.back} />
      {services ? <LegacyHost services={services} /> : <Note style={{padding: hub.space.page}}>预览里没有宿主服务。</Note>}
    </View>
  )
}
