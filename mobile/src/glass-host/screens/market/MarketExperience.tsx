import {requestError} from "../../data/request-error"
import {captureDisplayContext, confirmDisplayInstall} from "../../data/installed-display"
import React, {useRef, useState} from "react"
import {Animated, Pressable, ScrollView, Text, View} from "react-native"
import {duration, timing} from "../../components/motion"
import {EmptyState, ExperienceIcon, FadeIn, Gap, ListRow, NavBack, Pill, SectionLabel} from "../../components/primitives"
import {capabilityName, elapsed} from "../../data/format"
import {useQuery} from "../../data/store"
import type {ExperienceRow, MarketCard} from "../../data/types"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"
import {modeLabel, iconUrlOf} from "./Market"

const c = hub.color
type Detail = Awaited<ReturnType<ReturnType<Hub["source"]>["extras"]["marketDetail"]>>

/** Where 返回 goes, named after the page underneath. */
const backLabels: Partial<Record<HubRoute["name"], string>> = {
  market: "Market",
  home: "Experiences",
  "my-experiences": "我的",
  apps: "Apps",
  assets: "Assets",
}
/** 缺能力时的那一句「它要……才能工作」; the contract has no such line, so per Experience with a fallback. */
const needsLine: Record<string, string> = {"home-cook": "它要看着你切菜才能工作。"}

/**
 * Market 里的 Experience 详情：头部（图标、名字、一句话、安装 / 已安装 · 开着 + 管理）、
 * 数据卡、介绍、提醒策略、产出、权限。往下滑，顶上淡入一条带名字和动作的小顶栏。
 * 装一个实时的而另一个实时的开着：底部弹卡问要不要现在换（P1RealtimeConflict）。
 */
export function MarketExperience({route}: {route: HubRoute}) {
  const slug = route.name === "market-experience" ? route.slug : ""
  const h = useHub()
  const detail = useQuery(`market-detail:${slug}`, (s) => s.extras.marketDetail(slug))
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState(false)
  const [justInstalled, setJustInstalled] = useState(false)
  const [barAt, setBarAt] = useState(120)
  const bar = useRef(new Animated.Value(0)).current
  const barShown = useRef(false)
  const [barOn, setBarOn] = useState(false)
  const stack = h.nav.state.stacks[h.nav.state.tab]
  const below = stack.at(-2)
  const back = (below && backLabels[below.name]) ?? "返回"

  const onScroll = (y: number) => {
    const show = y > barAt
    if (show === barShown.current) return
    barShown.current = show
    setBarOn(show)
    timing(bar, show ? 1 : 0, duration.fast).start()
  }

  const d = detail.data
  if (!d) return (
    <View style={{flex: 1}}>
      <NavBack label={back} onPress={h.nav.back} />
      <View style={{paddingHorizontal: hub.space.page, paddingTop: 24}}>
        {detail.error ? (
          <EmptyState
            title={detail.error.code === "not_found" ? "这个 Experience 暂时不可用" : requestError(detail.error).title}
            body={detail.error.code === "not_found" ? "目录里有它，但详情没有准备好。" : requestError(detail.error).body}
            action="重试"
            onAction={() => void detail.reload()}
          />
        ) : (
          <Text style={[hubType.body, {color: c.weak}]}>正在加载详情…</Text>
        )}
      </View>
    </View>
  )
  const card = d.card
  const installed = card.installed || justInstalled

  const install = async () => {
    setBusy(true)
    const context = captureDisplayContext()
    const ok = await h.act(() => h.source().api.install(card.product_id), "primary")
    if (!ok) return setBusy(false)
    confirmDisplayInstall(context, card)
    setJustInstalled(true)
    setBusy(false)
    if (card.mode === "realtime") await askToSwap(h, card, setAsking)
  }

  // 没装：实心安装（这一页唯一的主动作）。装好：管理（灰底）；换不换的弹卡开着时是「已安装」。
  const action = (bar = false) => !installed ? (
    <Pill label="安装" size="md" busy={busy} testID={bar ? "install-bar" : "install"} onPress={() => void install()} />
  ) : asking ? (
    <View style={{paddingVertical: 8, paddingHorizontal: 18, borderRadius: hub.radius.pill, backgroundColor: c.fill}}>
      <Text style={[hubType.button, {color: c.sec}]}>已安装</Text>
    </View>
  ) : (
    <Pill label="管理" size="md" variant="fill" testID={bar ? "manage-bar" : "manage"} onPress={() => h.nav.push({name: "experience", slug})} />
  )

  return (
    <View style={{flex: 1}}>
      <ScrollView
        testID="market-experience"
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={(e) => onScroll(e.nativeEvent.contentOffset.y)}
        contentContainerStyle={{paddingBottom: 40}}>
        <NavBack label={back} onPress={h.nav.back} />
        <Gap h={6} />
        <View style={{paddingHorizontal: hub.space.page}}>
          <View
            style={{flexDirection: "row", alignItems: "center", gap: 14}}
            onLayout={(e) => setBarAt(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
            <ExperienceIcon name={card.name} slug={card.slug} size={66} iconUrl={iconUrlOf(card.icon_url)} />
            <View style={{flex: 1, minWidth: 0}}>
              <Text style={{fontSize: 20, fontWeight: "600", letterSpacing: -0.44, lineHeight: 26, color: c.ink}}>{card.name}</Text>
              <Text style={{marginTop: 3, fontSize: 13, lineHeight: 18, color: c.weak}}>{card.summary}</Text>
              {installed && !asking && (
                <FadeIn style={{marginTop: 6, flexDirection: "row", alignItems: "center", gap: 6}}>
                  {d.enabled && <View style={{width: 6, height: 6, borderRadius: 3, backgroundColor: c.accent}} />}
                  <Text style={[hubType.meta, {color: c.weak}]}>{d.enabled ? "已安装 · 开着" : "已安装"}</Text>
                </FadeIn>
              )}
            </View>
            {action()}
          </View>

          {card.device_fit === "missing_capability" && !!card.missing?.length && (
            <>
              <Gap h={20} />
              <MissingNotice card={card} deviceName={d.deviceName} />
              <Gap h={12} />
            </>
          )}
          {card.device_fit !== "missing_capability" && <Gap h={20} />}

          <Stats hub={h} card={card} keepRate={d.keepRate} />
          <Gap h={20} />
          <Text style={[hubType.body, {color: c.ink}]}>{d.description}</Text>
          <Plain title="模型与声音" items={d.runtime ?? []} gap={26} />
          <Plain title="提醒策略" count={d.reminders.length} items={d.reminders} gap={26} />
          <Plain title="产出" items={d.outputs} gap={24} />
          <Plain title="权限" items={d.permissions} gap={24} />
        </View>
      </ScrollView>

      {/* MKExpScrolled: compact top bar, fast fade. */}
      <Animated.View
        pointerEvents="box-none"
        style={{position: "absolute", top: 0, left: 0, right: 0, opacity: bar, backgroundColor: c.bg}}>
        <Animated.View
          pointerEvents={barOn ? "auto" : "none"}
          style={{flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 2, paddingBottom: 14, paddingHorizontal: hub.space.page}}>
          <Text numberOfLines={1} style={{flex: 1, fontSize: 16, fontWeight: "600", color: c.ink}}>
            {card.name}
          </Text>
          {action(true)}
        </Animated.View>
      </Animated.View>
    </View>
  )
}

/**
 * P1RealtimeConflict: 装好的是实时的，而另一个实时的开着 / 正在跑 → 底部弹卡问现在换不换。
 * 换成它 → setEnabled(confirmed) → 第一次用到时要权限（fake）→ 回首页。
 */
async function askToSwap(h: Hub, card: MarketCard, setAsking: (v: boolean) => void) {
  const {api, extras} = h.source()
  let other: ExperienceRow | undefined
  let doing: string | undefined
  try {
    const mine = await api.experiences()
    other = mine.realtime.find((r) => r.slug !== card.slug && r.state !== "installed")
    const self = mine.realtime.find((r) => r.slug === card.slug)
    if (!other || (self && self.state !== "installed")) return
    if (other.state === "running") {
      const running = (await api.home()).happening.find((r) => r.slug === other!.slug)
      if (running) doing = `${running.status_line.split(" · ")[0]}（${elapsed(running.started_at)}）`
    }
  } catch {
    return
  }
  const busyName = other.name
  const body = doing
    ? `实时的一次只能开一个。${busyName}${doing}，换了它就停下，已经记下的会留着。`
    : `实时的一次只能开一个。现在开着的是${busyName}，换了它就关掉。`
  setAsking(true)
  h.overlay.sheet(
    (close) => (
      <View testID="swap-sheet">
        <View style={{flexDirection: "row", alignItems: "center", gap: 10}}>
          <ExperienceIcon name={card.name} slug={card.slug} size={26} iconUrl={iconUrlOf(card.icon_url)} />
          <Text style={{fontSize: 13, color: c.weak}}>{card.name} · 装好了</Text>
        </View>
        <Text style={[hubType.sheetTitle, {marginTop: 14, color: c.ink}]}>现在就换成它吗？</Text>
        <Text style={{marginTop: 8, fontSize: 13, lineHeight: 21.5, color: c.sec}}>{body}</Text>
        <View style={{marginTop: 22, flexDirection: "row", gap: 10}}>
          <Pill label="先不换" variant="fill" size="lg" grow testID="swap-later" onPress={close} />
          <Pill
            label="换成它"
            size="lg"
            grow
            testID="swap-now"
            onPress={async () => {
              close()
              const ok = await h.act(() => api.setEnabled(card.slug, true, true), "primary")
              if (!ok) return
              extras.requestFirstUse?.(card.slug, "aios.permission.camera")
              h.nav.root("experiences")
            }}
          />
        </View>
      </View>
    ),
    () => setAsking(false),
  )
}

/** P1NeedsCapability: the glasses lack something it needs; it can still be installed. */
function MissingNotice({card, deviceName}: {card: MarketCard; deviceName: string}) {
  const cap = capabilityName[card.missing![0]] ?? card.missing![0]
  return (
    <View testID="missing-capability" style={{backgroundColor: c.card, borderRadius: hub.radius.tile, paddingVertical: 15, paddingHorizontal: 16}}>
      <Text style={{fontSize: 15, fontWeight: "600", letterSpacing: -0.15, lineHeight: 21, color: c.ink}}>
        你的 {deviceName || "眼镜"} 没有{cap}
      </Text>
      <Text style={{marginTop: 5, fontSize: 13, lineHeight: 21.5, color: c.sec}}>
        {needsLine[card.slug] ?? `它要用${cap}才能工作。`}可以先装上，等你戴上有{cap}的眼镜，它就开始工作。
      </Text>
    </View>
  )
}

/** 装了之后没关掉 / 开发者 / 类型. */
function Stats({hub: h, card, keepRate}: {hub: Hub; card: MarketCard; keepRate?: number}) {
  const cell = (label: string, value: React.ReactNode) => (
    <View style={{flex: 1, alignItems: "center"}}>
      <Text style={[hubType.section, {color: c.weak}]}>{label}</Text>
      <View style={{marginTop: 5}}>{typeof value === "string" ? <Text style={[{fontSize: 13, lineHeight: 18, color: c.ink}, numeric]}>{value}</Text> : value}</View>
    </View>
  )
  return (
    <View style={{flexDirection: "row", backgroundColor: c.card, borderRadius: hub.radius.tile, paddingVertical: 14, paddingHorizontal: 8}}>
      {cell("装了之后没关掉", keepRate === undefined ? "—" : `${keepRate}%`)}
      {cell(
        "开发者",
        <Pressable
          testID="developer"
          accessibilityRole="link"
          accessibilityLabel={`开发者 ${card.developer.name}`}
          hitSlop={10}
          onPress={() => h.nav.push({name: "developer", developerId: card.developer.developer_id})}>
          <Text style={{fontSize: 13, lineHeight: 18, color: c.devInk}}>{card.developer.name}</Text>
        </Pressable>,
      )}
      {cell("类型", [modeLabel(card.mode), ...(card.categories ?? [])].join(" · "))}
    </View>
  )
}

/** A section of plain two-line rows (提醒策略 / 产出 / 权限). */
function Plain({title, count, items, gap}: {title: string; count?: number; items: Detail["reminders"]; gap: number}) {
  if (!items.length) return null
  return (
    <>
      <Gap h={gap} />
      <SectionLabel title={title} right={count} />
      {items.map(([t, m], i) => (
        <ListRow key={t} title={t} meta={m} right={null} last={i === items.length - 1} pad={[10, 2]} />
      ))}
    </>
  )
}
