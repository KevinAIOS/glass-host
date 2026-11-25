import React, {useEffect, useRef, useState, useSyncExternalStore} from "react"
import {Animated, Pressable, ScrollView, Text, View, useColorScheme, useWindowDimensions} from "react-native"
import {BatteryWarning} from "lucide-react-native"
import {FadingGlassesArtwork, GlassesArtwork} from "../GlassesArtwork"
import {
  BigTitle,
  BreathingDot,
  Card,
  CheckGlyph,
  Chevron,
  ExperienceIcon,
  Gap,
  GlassesGlyph,
  ListRow,
  Page,
  Pill,
  Press,
  ProgressBar,
  num,
  RowHint,
  RowValue,
  SectionLabel,
  TextLink,
} from "../components/primitives"
import {EmptyIntro, OfflineBlock} from "../components/OfflineBlock"
import {AccountAvatar} from "./AccountAvatar"
import {answeredHold, curve as timingCurve, duration, fade, timing, useReducedMotion} from "../components/motion"
import {useDevices, type Glasses} from "../data/device"
import {batterySeverity} from "../data/battery"
import {selfGateBypassed, subscribeDevFlags} from "../data/dev-flags"
import {ago, elapsed} from "../data/format"
import {glassesHasArtwork} from "../glasses-model"
import {invalidate, useQuery} from "../data/store"
import {captureDisplayContext, confirmDisplayInstall, useInstalledExperiences} from "../data/installed-display"
import {useHomeDisplay} from "../data/home-cache"
import type {ExperienceRow, Home as HomeData, InboxPreview, MarketCard, Running} from "../data/types"
import {archivo, dark, hub, hubType, numeric} from "../theme"
import {openAsk} from "./asks/AskSheets"
import {iconUrlOf} from "./market/Market"
import {useStartError} from "./experiences/RealtimeRunner"
import {AssistantExperienceCard, PreparingAssistantExperienceCard, useAssistantExperience, useAssistantPreparation} from "./experiences/AssistantExperience"
import {NowText, usePackagedActivity} from "./experiences/ActivityNow"
import type {AssistantExperienceView} from "../assistant-experience"
import type {VisualPreparationSnapshot} from "../perception/visual-preparation"
import {useHub, type Hub} from "./context"
import {deviceLine} from "./settings/DevicePage"
import {openPairing} from "./settings/Pairing"

const c = hub.color
const needsLabel: Record<NonNullable<ExperienceRow["needs"]>, string> = {
  permission: "要你授权",
  capability: "眼镜缺能力",
  glasses: "等眼镜回来",
}

/**
 * 首页：设备卡、需要你、正在发生、守候中、刚刚发生。
 * 设备卡往下滑滚走后，顶上淡入一条小顶栏（眼镜名 + 电量）。
 */
export function Home() {
  const h = useHub()
  const home = useHomeDisplay()
  const mine = useInstalledExperiences()
  const assistant = useAssistantExperience()
  const preparing = useAssistantPreparation()
  const devices = useDevices()
  const [collapseAt, setCollapseAt] = useState(260)
  const bar = useRef(new Animated.Value(0)).current
  const barShown = useRef(false)
  const data = home.data
  const installed = (mine.data?.realtime.length ?? 0) + (mine.data?.guardian.length ?? 0)
  // Pairing starts only from the user's connection/add action. At startup the
  // restored device list may still be empty; that is not a request to pair.

  const onScroll = (y: number) => {
    const show = y > collapseAt
    if (show === barShown.current) return
    barShown.current = show
    timing(bar, show ? 1 : 0, duration.fast).start()
  }
  const noGlasses = devices.devices.length === 0
  return (
    <View style={{flex: 1}}>
      <Page
        testID="home"
        scrollEventThrottle={16}
        onScroll={(e) => onScroll(e.nativeEvent.contentOffset.y)}
        gutter={false}>
        <BigTitle title="Experiences" right={<AccountAvatar onPress={h.nav.openAccount} />} />
        <View onLayout={(e) => setCollapseAt(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
          {noGlasses ? <NoGlassesCard hub={h} /> : <DeviceCarousel hub={h} />}
        </View>
        <View style={{paddingHorizontal: hub.space.page}}>
          {home.error && <OfflineBlock onRetry={home.reload} loading={home.loading} error={home.error} empty={!data && installed === 0} />}
          {!data && (home.error || installed > 0) ? (
            <>
              {installed > 0 && (
                <ListRow testID="open-my-experiences" title="我的 Experience" meta="运行状态待同步" right={<RowValue>{installed}</RowValue>}
                  onPress={() => h.nav.push({name: "my-experiences"})} last pad={[14, 4]} />
              )}
            </>
          ) : data ? (
            <HomeBody
              hub={h}
              data={data}
              installed={installed}
              noGlasses={noGlasses}
              recent={(data.recent ?? []).map(row => ({text: row.text, meta: row.experience_name, at: row.at, outputId: row.output_id}))}
              waiting={mine.cached ? [] : (mine.data?.realtime ?? []).filter((row) => row.state === "enabled" && !data.happening.some((r) => r.slug === row.slug))}
              glassesOn={devices.active?.phase === "connected"}
              assistant={assistant}
              preparing={preparing}
            />
          ) : null}
        </View>
      </Page>
      <CollapsedBar opacity={bar} device={devices.active} onPress={() => h.nav.push({name: "device"})} onAvatar={h.nav.openAccount} />
    </View>
  )
}

function HomeBody({
  hub: h,
  data,
  installed,
  noGlasses,
  recent,
  waiting,
  glassesOn,
  assistant,
  preparing,
}: {
  hub: Hub
  data: HomeData
  installed: number
  noGlasses: boolean
  recent: {text: string; meta: string; at: number; outputId?: string}[]
  /** Realtime Experiences that are on but have no Activity yet (glasses away, starting). */
  waiting: ExperienceRow[]
  glassesOn: boolean
  /** 可乐 after become_experience (null while it only answers questions). */
  assistant: AssistantExperienceView | null
  preparing: VisualPreparationSnapshot
}) {
  const starters = useQuery(installed === 0 ? "starters" : null, (s) => s.extras.starters())
  // A woken guardian is under 正在发生 (its Activity card) until its Activity ends, then back here.
  const guarding = data.guarding.filter((row) => !data.happening.some((r) => r.slug === row.slug))
  const recentItems = recent.slice(0, 3)
  const quiet = !data.needs_you.count && !data.happening.length && !waiting.length && !assistant && !preparing
  if (installed === 0 && quiet)
    return (
      <>
        <Gap h={noGlasses ? 26 : 24} />
        {noGlasses ? <SectionLabel title="可以先装上" /> : <EmptyIntro />}
        <Starters hub={h} cards={starters.data ?? []} quiet={noGlasses} />
        {starters.error && <OfflineBlock onRetry={starters.reload} loading={starters.loading} error={starters.error} empty inline />}
        {!noGlasses && (
          <View style={{paddingTop: 18, alignItems: "center"}}>
            <TextLink label="看看还有什么" color={c.sec} onPress={() => h.nav.root("market")} testID="see-more" />
          </View>
        )}
      </>
    )
  return (
    <>
      {data.needs_you.count > 0 && (
        <>
          <Gap h={hub.space.group} />
          <SectionLabel title="需要你" right={data.needs_you.count} />
          <NeedsYou hub={h} items={data.needs_you.items} />
        </>
      )}
      {data.happening.length + waiting.length + (assistant || preparing ? 1 : 0) > 0 && (
        <>
          <Gap h={hub.space.group} />
          <SectionLabel title="正在发生" />
          {preparing ? <PreparingAssistantExperienceCard view={preparing} />
            : assistant ? <AssistantExperienceCard hub={h} view={assistant} offline={data.device.state !== "connected"} /> : null}
          {data.happening.map((r) => (
            <HappeningCard key={r.slug} hub={h} running={r} offline={data.device.state !== "connected"} />
          ))}
          {waiting.map((row) => (
            <WaitingCard key={row.slug} hub={h} row={row} glassesOn={glassesOn} />
          ))}
        </>
      )}
      {guarding.length > 0 && (
        <>
          <Gap h={hub.space.group} />
          <SectionLabel title="守候中" right={guarding.length} />
          {guarding.map((row, i) => (
            <ListRow
              key={row.slug}
              testID={`guard-${row.slug}`}
              title={row.name}
              left={<ExperienceIcon name={row.name} slug={row.slug} size={26} iconUrl={iconUrlOf(row.icon_url)} />}
              right={<RowHint>{row.needs ? needsLabel[row.needs] : (row.status_line ?? row.trigger_summary)}</RowHint>}
              onPress={() => h.nav.push({name: "experience", slug: row.slug})}
              last={i === guarding.length - 1}
              pad={[9, 4]}
            />
          ))}
          {installed === 1 && !data.happening.length && (
            <>
              <Text style={{paddingTop: 14, paddingHorizontal: 4, fontSize: 13, lineHeight: 22, color: c.sec}}>
                装好了，还没遇到需要它的时候。它不用你打开。
              </Text>
              <View style={{paddingTop: 20, alignItems: "center"}}>
                <TextLink label="再装几个" onPress={() => h.nav.root("market")} />
              </View>
            </>
          )}
        </>
      )}
      {recent.length > 0 && installed > 1 && (
        <>
          <Gap h={20} />
          <SectionLabel title="刚刚发生" />
          {recentItems.map((r, i) => (
            <ListRow
              key={r.text}
              title={r.text}
              meta={`${r.meta} · ${ago(r.at)}`}
              right={r.outputId ? undefined : null}
              onPress={r.outputId ? () => h.nav.push({name: "reader", outputId: r.outputId!}) : undefined}
              last={i === recentItems.length - 1}
            />
          ))}
        </>
      )}
      {installed > 0 && (
        <>
          <Gap h={20} />
          <ListRow
            testID="open-my-experiences"
            title="我的 Experience"
            right={<RowValue>{installed}</RowValue>}
            onPress={() => h.nav.push({name: "my-experiences"})}
            last
            pad={[14, 4]}
          />
          <Text style={{paddingTop: 22, textAlign: "center", fontSize: 12, color: c.weak}}>到底了</Text>
        </>
      )}
    </>
  )
}

// ------------------------------------------------------------------ 需要你
function NeedsYou({hub: h, items}: {hub: Hub; items: InboxPreview[]}) {
  const [answered, setAnswered] = useState<string | null>(null)
  return (
    <>
      {items.map((item, i) => (
        <AskRow
          key={item.item_id}
          item={item}
          last={i === items.length - 1}
          answered={answered === item.item_id}
          onPress={async () => {
            const done = await openAsk(h, item.item_id)
            if (done) setAnswered(item.item_id)
          }}
          onGone={() => {
            setAnswered(null)
            invalidate()
          }}
        />
      ))}
    </>
  )
}
/** 回答完的一条：先打勾，停 0.44 秒，再淡出、收起高度。 */
function AskRow({
  item,
  last,
  answered,
  onPress,
  onGone,
}: {
  item: InboxPreview
  last: boolean
  answered: boolean
  onPress(): void
  onGone(): void
}) {
  const check = useRef(new Animated.Value(0)).current
  const out = useRef(new Animated.Value(1)).current
  const [height, setHeight] = useState<number | null>(null)
  const size = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!answered) return
    Animated.sequence([
      fade(check, 1, duration.fast),
      Animated.delay(answeredHold),
      Animated.parallel([
        fade(out, 0, duration.fast),
        Animated.timing(size, {toValue: 0, duration: duration.standard, easing: timingCurve, useNativeDriver: false}),
      ]),
    ]).start(onGone)
  }, [answered, check, out, size, onGone])
  const meta = `${item.kind_label ?? item.experience_name} · ${ago(item.created_at)}`
  return (
    <Animated.View
      onLayout={(e) => height === null && setHeight(e.nativeEvent.layout.height)}
      style={{opacity: out, overflow: "hidden", ...(height !== null && answered ? {height: size.interpolate({inputRange: [0, 1], outputRange: [0, height]})} : {})}}>
      <ListRow
        testID={`ask-${item.item_id}`}
        title={item.question}
        meta={meta}
        onPress={answered ? undefined : onPress}
        right={
          answered ? (
            <Animated.View style={{opacity: check, width: 20, height: 20, borderRadius: 10, backgroundColor: c.accent, alignItems: "center", justifyContent: "center"}}>
              <CheckGlyph />
            </Animated.View>
          ) : undefined
        }
        last={last}
      />
    </Animated.View>
  )
}

// ------------------------------------------------------------------ 正在发生
function HappeningCard({hub: h, running, offline}: {hub: Hub; running: Running; offline: boolean}) {
  // Its Activity on this phone's Runtime Workbench (task + 现在); without it, the Hub's status line.
  const live = usePackagedActivity(running.slug)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const stop = async () => {
    if (pending.current || stopping) return
    pending.current = true
    setBusy(true)
    const context = captureDisplayContext()
    const current = () => {
      const now = captureDisplayContext()
      return context.scope === now.scope && context.epoch === now.epoch && context.source === now.source
    }
    try {
      const ok = await h.act(async confirmed => {
        if (!current()) throw new Error("账号或后端已切换")
        if (confirmed) setStopping(true)
        const result = await context.source.api.stop(running.slug, confirmed)
        if (result.ok && current()) setStopping(true)
        return result
      })
      if (!ok || !current()) setStopping(false)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])
  return (
    <Press
      testID={`happening-${running.slug}`}
      accessibilityRole="button"
      onPress={() => h.nav.push({name: "experience", slug: running.slug})}
      style={{backgroundColor: c.card, borderRadius: hub.radius.card, paddingTop: 15, paddingHorizontal: 16, paddingBottom: 14, marginBottom: 10}}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        {offline ? <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.weak}} /> : <BreathingDot />}
        <Text style={[hubType.row, {flex: 1, fontWeight: "600", color: c.ink}]}>{running.name}</Text>
        <Text style={[hubType.meta, numeric, {color: c.weak}]}>{num(elapsed(running.started_at))}</Text>
      </View>
      {live?.task ? (
        <Text numberOfLines={1} style={{marginTop: 9, fontSize: 13, lineHeight: 20, color: c.sec}}>{`任务：${live.task}`}</Text>
      ) : null}
      {live ? (
        <NowText
          testID={`now-${running.slug}`}
          steps={live.steps}
          fallback={running.status_line}
          style={{marginTop: live.task ? 0 : 9, fontSize: 13, lineHeight: 20, color: c.sec}}
        />
      ) : (
        <Text style={{marginTop: 9, fontSize: 13, lineHeight: 20, color: c.sec}}>{running.status_line}</Text>
      )}
      <View style={{marginTop: 13, flexDirection: "row"}}>
        <Pill
          label={stopping ? "正在停下…" : "停下"}
          variant="stop"
          testID={`stop-${running.slug}`}
          disabled={busy || stopping}
          onPress={() => void stop()}
        />
      </View>
    </Press>
  )
}

/**
 * A realtime Experience that is on but not running yet: same card, grey dot (only
 * working ones breathe), saying what it waits for. 停下 turns it off.
 */
function WaitingCard({hub: h, row, glassesOn}: {hub: Hub; row: ExperienceRow; glassesOn: boolean}) {
  const startError = useStartError(row.slug)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const stop = async () => {
    if (pending.current || stopping) return
    pending.current = true
    setBusy(true)
    const context = captureDisplayContext()
    const current = () => {
      const now = captureDisplayContext()
      return context.scope === now.scope && context.epoch === now.epoch && context.source === now.source
    }
    try {
      const ok = await h.act(async confirmed => {
        if (!current()) throw new Error("账号或后端已切换")
        if (confirmed) setStopping(true)
        const result = await context.source.api.setEnabled(row.slug, false, confirmed)
        if (result.ok && current()) setStopping(true)
        return result
      })
      if (!ok || !current()) setStopping(false)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const line =
    row.needs === "permission" ? "要你授权后才能开始"
    : row.needs === "capability" ? "这副眼镜缺它要用的能力"
    : !glassesOn ? "眼镜连上就开始"
    : startError ? `没能开始：${startError}（1 分钟后再试）`
    : "正在启动…"
  return (
    <Press
      testID={`waiting-${row.slug}`}
      accessibilityRole="button"
      onPress={() => h.nav.push({name: "experience", slug: row.slug})}
      style={{backgroundColor: c.card, borderRadius: hub.radius.card, paddingTop: 15, paddingHorizontal: 16, paddingBottom: 14, marginBottom: 10}}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.weak}} />
        <Text style={[hubType.row, {flex: 1, fontWeight: "600", color: c.ink}]}>{row.name}</Text>
      </View>
      <Text style={{marginTop: 9, fontSize: 13, lineHeight: 20, color: c.sec}}>{line}</Text>
      <View style={{marginTop: 13, flexDirection: "row"}}>
        <Pill
          label={stopping ? "正在停下…" : "停下"}
          variant="stop"
          testID={`stop-${row.slug}`}
          disabled={busy || stopping}
          onPress={() => void stop()}
        />
      </View>
    </Press>
  )
}

// ------------------------------------------------------------------ 设备卡
function useDeviceCardColors() {
  return useColorScheme() === "dark"
    ? {...hub.color, card: dark.panel, ink: dark.ink, sec: dark.muted, weak: dark.muted, chevron: dark.muted, line: dark.line}
    : hub.color
}
function NewGlassesArt() {
  return (
    <View style={{height: 118, backgroundColor: hub.color.white, alignItems: "center", justifyContent: "center", overflow: "hidden"}}>
      <View style={{filter: [{grayscale: 1}], opacity: 0.28}}>
        <GlassesArtwork width={278} name="Wayfarer" />
      </View>
      <View style={{position: "absolute", width: 44, height: 44, borderRadius: 22, backgroundColor: hub.color.white, alignItems: "center", justifyContent: "center", shadowColor: "#000", shadowOpacity: 0.12, shadowRadius: 6, shadowOffset: {width: 0, height: 1}, elevation: 3}}>
        <Text style={{fontSize: 28, fontWeight: "300", lineHeight: 32, color: hub.color.ink}} accessibilityElementsHidden>+</Text>
      </View>
    </View>
  )
}
// The status line is shared with the device page (deviceLine in DevicePage).
function DeviceCard({hub: h, device, width}: {hub: Hub; device: Glasses; width?: number}) {
  const c = useDeviceCardColors()
  const {gateway, activeId} = useDevices()
  const reduce = useReducedMotion()
  const selfBypass = useSyncExternalStore(subscribeDevFlags, selfGateBypassed, selfGateBypassed)
  const on = device.phase === "connected"
  const batteryLow = on && ["low", "critical"].includes(batterySeverity(device.battery, device.charging))
  const dim = useRef(new Animated.Value(on ? 0 : 1)).current
  useEffect(() => {
    // 眼镜断开 / 连回来：慢档 0.48s 褪色。
    timing(dim, on ? 0 : 1, duration.slow).start()
  }, [on, dim])
  const extra =
    device.linkReason === "meta-authorization" ? (
      <FooterLink label="去 Meta AI 授权" onPress={() => openPairing(h)} testID="authorize-meta" />
    ) : device.linkReason === "meta-unavailable" ? null
    : device.linkReason === "firmware-incompatible" ? (
      <View style={{paddingHorizontal: 16, paddingBottom: 14}}><Text style={{fontSize: 13, lineHeight: 20, color: c.sec}}>请在 Meta AI 中更新眼镜固件</Text></View>
    ) : device.phase === "nearby" ? (
      <FooterLink label="重新连接" onPress={() => gateway.reconnect(device.id)} testID="reconnect" />
    ) : device.phase === "reconnecting" ? (
      <View style={{paddingHorizontal: 16, paddingBottom: 14}}>
        <View style={{borderTopWidth: hub.size.hairline, borderTopColor: c.line, paddingTop: 11, flexDirection: "row", alignItems: "center", gap: 8}}>
          <BreathingDot running={!reduce} />
          <Text style={{fontSize: 14, color: c.sec}}>{device.switching ? "正在连接" : "正在重新连接"}</Text>
        </View>
      </View>
    ) : device.phase === "failed" ? (
      <View style={{paddingHorizontal: 16, paddingBottom: 14}}>
        <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, paddingBottom: 10}}>把眼镜放回充电盒，盖上再打开，然后再试</Text>
        <TextLink label="再试一次" onPress={() => gateway.reconnect(device.id)} testID="retry-reconnect" />
      </View>
    ) : device.phase === "battery" ? (
      <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, paddingHorizontal: 16, paddingBottom: 14}}>放回充电盒，充上电会自己连回来</Text>
    ) : device.phase === "in-case" ? (
      <Text style={{fontSize: 13, lineHeight: 20, color: c.sec, paddingHorizontal: 16, paddingBottom: 14}}>盒盖合着时不连接，打开盒盖或拿出眼镜会自己连回来</Text>
    ) : device.id !== activeId && device.phase === "connected" ? (
      <FooterLink label="换成这副" onPress={() => gateway.select(device.id)} testID="select-glasses" />
    ) : null
  return (
    <Press
      testID={`device-card-${device.id}`}
      accessibilityRole="button"
      accessibilityLabel={`${device.name}，${deviceLine(device)}`}
      onPress={() => h.nav.push({name: "device", deviceId: device.id})}
      outerStyle={{width, alignSelf: "stretch"}}
      style={{width, flex: 1, backgroundColor: c.card, borderRadius: hub.radius.card, overflow: "hidden"}}>
      <View style={{height: 118, backgroundColor: c.white, alignItems: "center", justifyContent: "center", overflow: "hidden"}}>
        {glassesHasArtwork(device.name, device.profile) ? (
          <FadingGlassesArtwork width={278} name={device.name} profile={device.profile} dim={dim} />
        ) : (
          <Animated.View style={{opacity: dim.interpolate({inputRange: [0, 1], outputRange: [1, 0.45]})}}>
            <View style={{alignItems: "center"}}>
              <Text style={[hubType.cardTitle, {color: hub.color.sec}]}>{device.name}</Text>
            </View>
          </Animated.View>
        )}
      </View>
      <View style={{flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingBottom: extra ? 10 : 14}}>
        <View style={{flex: 1, minWidth: 0}}>
          <Text style={[hubType.cardTitle, {color: c.ink}]}>{device.name}</Text>
          <View style={{flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3}}>
            {batteryLow && <BatteryWarning size={13} color={c.red} accessibilityLabel="低电量" />}
            <Text testID="device-status" style={[hubType.meta, numeric, {color: batteryLow ? c.red : c.weak, flexShrink: 1}]}>
              {num(deviceLine(device))}
            </Text>
          </View>
          {selfBypass && (
            <Text testID="self-gate-bypass-hint" style={[hubType.meta, {color: c.red, marginTop: 3}]}>
              测试模式：不按音量判断本人（记得关）
            </Text>
          )}
        </View>
        <Chevron color={c.chevron} />
      </View>
      {extra}
    </Press>
  )
}
function FooterLink({label, onPress, testID}: {label: string; onPress(): void; testID?: string}) {
  const c = useDeviceCardColors()
  return (
    <View style={{paddingHorizontal: 16, paddingBottom: 14}}>
      <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={{borderTopWidth: hub.size.hairline, borderTopColor: c.line, paddingTop: 11}}>
        <Text style={{fontSize: 14, fontWeight: "500", color: c.accent}}>{label}</Text>
      </Pressable>
    </View>
  )
}
/** 设备卡横滑；最后一张是「连一副新的」。切换设备在卡片详情中，不因横滑而连接。 */
function DeviceCarousel({hub: h}: {hub: Hub}) {
  const c = useDeviceCardColors()
  const {devices, activeId, pairingProfile} = useDevices()
  const {width} = useWindowDimensions()
  const [page, setPage] = useState(0)
  const carousel = useRef<ScrollView>(null)
  const cardW = width - hub.space.page * 2
  const pageW = cardW + 10
  const ordered = [...devices].sort((a, b) =>
    Number(b.phase === "connected") - Number(a.phase === "connected") ||
    Number(b.id === activeId) - Number(a.id === activeId))
  const connectedId = devices.find(d => d.phase === "connected")?.id
  useEffect(() => {
    carousel.current?.scrollTo({x: 0, animated: false})
    setPage(0)
  }, [activeId, connectedId])
  const addHint = pairingProfile === "aios.device.meta-rayban" || devices.some((d) => d.profile === "aios.device.meta-rayban")
    ? "把眼镜放回盒子，拉开拉条" : "按眼镜厂商的指引进入配对模式"
  const count = ordered.length + 1
  return (
    <View>
      <ScrollView
        horizontal
        testID="device-carousel"
        ref={carousel}
        showsHorizontalScrollIndicator={false}
        snapToInterval={pageW}
        decelerationRate="fast"
        // Keep the device cards aligned at their compact content height.
        contentContainerStyle={{paddingHorizontal: hub.space.page, gap: 10, alignItems: "stretch"}}
        onMomentumScrollEnd={(e) => {
          setPage(Math.round(e.nativeEvent.contentOffset.x / pageW))
        }}>
        {ordered.map((d) => (
          <DeviceCard key={d.id} hub={h} device={d} width={cardW} />
        ))}
        <Press
          testID="add-glasses"
          accessibilityRole="button"
          accessibilityLabel={`连一副新的，${addHint}`}
          onPress={() => openPairing(h, {add: true})}
          outerStyle={{width: cardW, alignSelf: "stretch"}}
          style={{width: cardW, flex: 1, backgroundColor: c.card, borderRadius: hub.radius.card, overflow: "hidden"}}>
          <NewGlassesArt />
          <View style={{flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingBottom: 14}}>
            <View style={{flex: 1, minWidth: 0}}>
              <Text style={[hubType.cardTitle, {color: c.ink}]}>连一副新的</Text>
              <Text style={[hubType.meta, {color: c.weak, marginTop: 3}]}>{addHint}</Text>
            </View>
            <Chevron color={c.chevron} />
          </View>
        </Press>
      </ScrollView>
      {count > 2 && (
        <View style={{flexDirection: "row", justifyContent: "center", gap: 5, paddingTop: 10}}>
          {Array.from({length: count}, (_, i) => (
            <View key={i} style={{width: 5, height: 5, borderRadius: 3, backgroundColor: i === page ? c.ink : c.chevron}} />
          ))}
        </View>
      )}
    </View>
  )
}
/** P0HomeNoGlass: 还没连眼镜 */
function NoGlassesCard({hub: h}: {hub: Hub}) {
  const c = useDeviceCardColors()
  return (
    <View style={{paddingHorizontal: hub.space.page}}>
      <Card style={{backgroundColor: c.card, alignItems: "center", paddingBottom: 22, paddingHorizontal: 22}}>
        <View style={{alignSelf: "stretch", marginHorizontal: -22}}><NewGlassesArt /></View>
        <Text style={{marginTop: 14, fontSize: 17, fontWeight: "600", letterSpacing: -0.25, color: c.ink}}>还没连眼镜</Text>
        <Text style={{marginTop: 6, fontSize: 13, lineHeight: 20, color: c.sec, textAlign: "center"}}>
          Experience 可以先装好，眼镜连上后它们就开始工作。
        </Text>
        <View style={{alignSelf: "stretch", marginTop: 18}}>
          <Pill label="连一副眼镜" size="lg" testID="pair-first" onPress={() => openPairing(h)} />
        </View>
      </Card>
    </View>
  )
}
function Starters({hub: h, cards, quiet}: {hub: Hub; cards: MarketCard[]; quiet: boolean}) {
  const [busy, setBusy] = useState<string | null>(null)
  return (
    <>
      {cards.map((card, i) => (
        <ListRow
          key={card.slug}
          testID={`starter-${card.slug}`}
          title={card.name}
          meta={card.summary}
          left={<ExperienceIcon name={card.name} slug={card.slug} size={38} iconUrl={iconUrlOf(card.icon_url)} />}
          onPress={() => h.nav.push({name: "market-experience", slug: card.slug})}
          right={
            card.installed ? (
              <RowHint>已安装</RowHint>
            ) : (
              <Pill
                label="安装"
                variant={quiet ? "fill" : "outline"}
                busy={busy === card.product_id}
                testID={`install-${card.slug}`}
                onPress={async () => {
                  setBusy(card.product_id)
                  const context = captureDisplayContext()
                  if (await h.act(() => h.source().api.install(card.product_id))) confirmDisplayInstall(context, card)
                  setBusy(null)
                }}
              />
            )
          }
          last={i === cards.length - 1}
        />
      ))}
    </>
  )
}
/** 折叠态：设备收进顶栏。 */
function CollapsedBar({
  opacity,
  device,
  onPress,
  onAvatar,
}: {
  opacity: Animated.Value
  device?: Glasses
  onPress(): void
  onAvatar(): void
}) {
  return (
    <Animated.View
      pointerEvents="box-none"
      style={{position: "absolute", top: 0, left: 0, right: 0, opacity, backgroundColor: c.bg, borderBottomWidth: hub.size.hairline, borderBottomColor: c.line}}>
      <Animated.View style={{flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 10, paddingBottom: 12, paddingHorizontal: hub.space.page}}>
        <Pressable testID="collapsed-device" onPress={onPress} style={{flexDirection: "row", alignItems: "center", gap: 9, flex: 1}}>
          <GlassesGlyph width={30} />
          <Text style={{fontSize: 15, fontWeight: "500", letterSpacing: -0.15, color: c.ink}}>{device?.name ?? "还没连眼镜"}</Text>
          <Chevron />
        </Pressable>
        {device?.battery !== undefined && device.phase === "connected" && (
          <View style={{flexDirection: "row", alignItems: "center", gap: 4}}>
            {["low", "critical"].includes(batterySeverity(device.battery, device.charging)) && <BatteryWarning size={14} color={c.red} accessibilityLabel="低电量" />}
            <Text style={[{fontSize: 13, color: ["low", "critical"].includes(batterySeverity(device.battery, device.charging)) ? c.red : c.sec}, numeric, archivo(400)]}>{device.battery}%</Text>
          </View>
        )}
        <AccountAvatar onPress={onAvatar} />
      </Animated.View>
    </Animated.View>
  )
}
