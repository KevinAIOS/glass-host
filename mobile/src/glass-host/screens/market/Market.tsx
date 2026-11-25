import type {ApiError} from "../../data/api"
import {requestError} from "../../data/request-error"
import {captureDisplayContext, confirmDisplayInstall} from "../../data/installed-display"
import React, {useCallback, useEffect, useRef, useState} from "react"
import {Image, Keyboard, Pressable, ScrollView, Text, View} from "react-native"
import Svg, {Defs, LinearGradient, Rect, Stop} from "react-native-svg"
import {
  BigTitle,
  Chips,
  EmptyState,
  ExperienceIcon,
  FadeIn,
  Gap,
  ListRow,
  Pill,
  Press,
  ProductIcon,
  SearchBox,
  SectionLabel,
  glyphFor,
  serif,
} from "../../components/primitives"
import {AccountAvatar} from "../AccountAvatar"
import {hubSource, type HubExtras} from "../../data/source"
import {useQuery} from "../../data/store"
import type {MarketCard} from "../../data/types"
import {hub, hubType} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"
import {storyHero} from "./Story"

const c = hub.color
const ALL = "全部"
/**
 * 这周想让你试试 — the label over the featured story. It belongs to this slot on
 * the Market page, not to the story: the contract's Story carries the piece
 * itself (title, subtitle, blocks) and nothing about where it is shown.
 */
export const STORY_KICKER = "这周想让你试试"

// ------------------------------------------------------------------ shared by the Market pages
export const modeLabel = (mode: MarketCard["mode"]) => (mode === "realtime" ? "实时" : "守候")
/** 「实时 · 开完会，纪要已经写好了」 */
export const cardMeta = (card: Pick<MarketCard, "mode" | "summary">) => `${modeLabel(card.mode)} · ${card.summary}`
export type StoryData = Awaited<ReturnType<HubExtras["story"]>>

/**
 * 列表里的「安装」：点了转一次圈，装好换成「已安装」（动效第 10 条）。
 * The installed flag is kept locally until the refetched list catches up, so it never flips back.
 */
export function useInstaller(h: Hub) {
  const [busy, setBusy] = useState<string | null>(null)
  const [done, setDone] = useState<Set<string>>(() => new Set())
  const install = useCallback(
    async (card: MarketCard) => {
      setBusy(card.product_id)
      const context = captureDisplayContext()
      const ok = await h.act(() => h.source().api.install(card.product_id), "primary")
      if (ok) {
        confirmDisplayInstall(context, card)
        setDone((s) => new Set(s).add(card.product_id))
      }
      setBusy(null)
      return ok
    },
    [h],
  )
  const installed = (card: MarketCard) => card.installed || done.has(card.product_id)
  return {busy, install, installed}
}
export type Installer = ReturnType<typeof useInstaller>

/** 安装 (outline: the same action repeated in a list) → one-shot spinner → 已安装 (weak text). */
export function InstallState({card, installer, variant = "outline", testID}: {card: MarketCard; installer: Installer; variant?: "outline" | "solid"; testID?: string}) {
  if (installer.installed(card))
    return (
      <FadeIn>
        <Text style={{flexShrink: 0, fontSize: 13, lineHeight: 18, color: c.weak}}>已安装</Text>
      </FadeIn>
    )
  return (
    <Pill
      label="安装"
      variant={variant}
      busy={installer.busy === card.product_id}
      testID={testID ?? `install-${card.slug}`}
      onPress={() => void installer.install(card)}
    />
  )
}

/** One Experience in a Market list: icon 46, name, 「实时 · summary」, 安装 / 已安装. */
export function MarketRow({card, last, installer, onPress}: {card: MarketCard; last?: boolean; installer: Installer; onPress(): void}) {
  return (
    <ListRow
      testID={`exp-${card.slug}`}
      title={card.name}
      meta={cardMeta(card)}
      left={<ExperienceIcon name={card.name} slug={card.slug} size={46} iconUrl={iconUrlOf(card.icon_url)} />}
      right={<InstallState card={card} installer={installer} />}
      onPress={onPress}
      last={last}
      pad={[11, 2]}
    />
  )
}

/** A card's icon_url is relative to the backend; the HTTP source knows the base. */
export function iconUrlOf(value?: string | null): string | undefined {
  const source = hubSource()
  const api = source.api as {iconUrl?: (value?: string | null) => string | undefined}
  return api.iconUrl ? api.iconUrl(value) : undefined
}

/** An App in Market search / on a developer page / in a 专题: icon, name, summary, grey 打开. */
export function AppRow({app, size = 46, last, onOpen}: {app: {id: string; name: string; summary: string; iconUrl?: string}; size?: number; last?: boolean; onOpen(): void}) {
  return (
    <ListRow
      testID={`app-${app.id}`}
      title={app.name}
      meta={app.summary}
      left={<ProductIcon iconUrl={app.iconUrl} glyph={glyphFor("app", app.name)} size={size} />}
      right={<Pill label="打开" variant="fill" testID={`open-${app.id}`} onPress={onOpen} />}
      onPress={onOpen}
      last={last}
      pad={[size === 44 ? 10 : 11, 2]}
    />
  )
}

/**
 * The story hero's picture: the story's cover photo (App Store Today style), or
 * without one the hero Experience's tile colour, darkened; both under the two
 * gradients the design lays over its photo so the white title always reads.
 */
export function HeroArt({base, coverUrl}: {base: string; coverUrl?: string}) {
  const [failed, setFailed] = useState(false)
  const photo = coverUrl && !failed
  return (
    <View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: base}}>
      {photo ? (
        <Image
          testID="story-cover"
          source={{uri: coverUrl}}
          onError={() => setFailed(true)}
          resizeMode="cover"
          style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0}}
        />
      ) : (
        <View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: c.ink, opacity: 0.35}} />
      )}
      <Svg width="100%" height="100%" style={{position: "absolute", top: 0, left: 0}} preserveAspectRatio="none" viewBox="0 0 10 100">
        <Defs>
          <LinearGradient id="heroUp" x1="0" y1="1" x2="0" y2="0">
            <Stop offset="0" stopColor="#000" stopOpacity={0.84} />
            <Stop offset="0.34" stopColor="#000" stopOpacity={0.52} />
            <Stop offset="0.66" stopColor="#000" stopOpacity={0.14} />
            <Stop offset="0.88" stopColor="#000" stopOpacity={0} />
          </LinearGradient>
          <LinearGradient id="heroDown" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#000" stopOpacity={0.42} />
            <Stop offset="0.26" stopColor="#000" stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={10} height={100} fill="url(#heroUp)" />
        <Rect x={0} y={0} width={10} height={100} fill="url(#heroDown)" />
      </Svg>
    </View>
  )
}
/** Serif title + subtitle at the bottom of a hero. */
export function HeroTitle({title, subtitle}: {title: string; subtitle: string}) {
  return (
    <>
      <Text style={{fontFamily: serif, fontSize: 30, fontWeight: "600", letterSpacing: -0.9, lineHeight: 33, color: c.white}}>{title}</Text>
      <Text style={{marginTop: 5, fontSize: 13, lineHeight: 18, color: c.white, opacity: 0.82}}>{subtitle}</Text>
    </>
  )
}

// ------------------------------------------------------------------ Market
/**
 * Market：搜索、分类、这周的专题、Experience 列表。分类原地筛（淡入，不换页）；
 * 点搜索框进搜索态，结果分 Experience 和 Apps 两段。
 */
export function Market(_: {route: HubRoute}) {
  const h = useHub()
  const [category, setCategory] = useState(ALL)
  const [searching, setSearching] = useState(false)
  const [q, setQ] = useState("")
  const query = q.trim()
  const installer = useInstaller(h)
  const scroll = useRef<ScrollView>(null)
  const active = h.nav.state.tab === "market"
  const wasActive = useRef(active)
  useEffect(() => {
    // Tab stacks stay mounted. Leaving Market starts a fresh visit; opening
    // a result and going back stays in this tab and keeps the search.
    if (wasActive.current && !active) {
      Keyboard.dismiss()
      setCategory(ALL)
      setQ("")
      setSearching(false)
      scroll.current?.scrollTo({y: 0, animated: false})
    }
    wasActive.current = active
  }, [active])

  const categories = useQuery("market-categories", (s) => s.api.categories())
  const list = useQuery(`market:${category === ALL ? "" : category}:`, (s) => s.api.market(category === ALL ? {} : {category}))
  // Which story to show is the backend's call (MarketPage.featured), not ours.
  const featured = category === ALL && !searching ? list.data?.featured : undefined
  const story = useQuery(featured ? `story:${featured.story_id}` : null, (s) => s.extras.story(featured!.story_id))
  const found = useQuery(searching && query ? `market::${query}` : null, (s) => s.api.market({q: query}))
  const apps = useQuery(searching && query ? "apps" : null, (s) => s.extras.apps())

  const open = (card: MarketCard) => h.nav.push({name: "market-experience", slug: card.slug})
  const cancel = () => {
    Keyboard.dismiss()
    setQ("")
    setSearching(false)
  }
  const title = <BigTitle title="Market" right={<AccountAvatar onPress={h.nav.openAccount} />} />

  // MKOffline: 连不上网, centered; what is installed keeps running.
  if (list.error && !list.data)
    return (
      <View style={{flex: 1}}>
        {title}
        <View style={{flex: 1, justifyContent: "center", paddingHorizontal: hub.space.page, paddingBottom: 60}}>
          <EmptyState
            title={requestError(list.error).title}
            body={requestError(list.error).body}
            action="重试"
            onAction={() => {
              void categories.reload()
              void list.reload()
            }}
          />
        </View>
      </View>
    )

  return (
    <View style={{flex: 1}}>
      {title}
      <ScrollView
        ref={scroll}
        testID="market"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        stickyHeaderIndices={searching ? undefined : [1]}
        contentContainerStyle={{paddingBottom: 32}}>
        <View style={{paddingHorizontal: hub.space.page, paddingBottom: searching ? 16 : 14}}>
          <SearchBox
            testID="market-search"
            placeholder="想让它替你做什么"
            value={q}
            onChangeText={(text) => {
              setQ(text)
              setSearching(true)
            }}
            onFocus={() => setSearching(true)}
            onCancel={searching ? cancel : undefined}
          />
        </View>
        {searching ? (
          <View />
        ) : (
          <View style={{backgroundColor: c.bg, paddingBottom: 16}}>
            <Chips
              items={[ALL, ...(categories.data ?? [])]}
              active={category}
              onChange={(item) => {
                setCategory(item)
                scroll.current?.scrollTo({y: 0, animated: false})
              }}
            />
          </View>
        )}
        <View style={{paddingHorizontal: hub.space.page}}>
          {searching ? (
            query ? (
              <SearchResults
                hub={h}
                query={query}
                cards={found.data?.items}
                apps={(apps.data ?? []).filter((a) => a.name.includes(query) || a.summary.includes(query))}
                installer={installer}
                error={found.error}
                onRetry={() => void found.reload()}
              />
            ) : null
          ) : (
            <FadeIn deps={[category, !!list.data]}>
              {category === ALL && story.data && (
                <>
                  <StoryHero hub={h} story={story.data} installer={installer} />
                  <Gap h={18} />
                </>
              )}
              {list.data?.items.map((card, i, all) => (
                <MarketRow key={card.slug} card={card} installer={installer} last={i === all.length - 1} onPress={() => open(card)} />
              ))}
              {category === ALL && !!list.data?.items.length && (
                <Text style={{marginTop: 22, paddingHorizontal: 2, fontSize: 12, lineHeight: 21, color: c.weak}}>
                  上架之前，每个 Experience 都要写清楚它要用你什么、拿去做什么。装完你随时可以逐条关掉。
                </Text>
              )}
            </FadeIn>
          )}
        </View>
      </ScrollView>
    </View>
  )
}

/** 这周想让你试试: the picture → 专题; the inner row → the hero Experience, with the page's one solid 安装. */
function StoryHero({hub: h, story, installer}: {hub: Hub; story: StoryData; installer: Installer}) {
  // The story's own first Experience is the one this slot offers to install.
  const card = storyHero(story.blocks)
  if (!card) return null
  return (
    <View style={{borderRadius: hub.radius.card, overflow: "hidden", backgroundColor: c.card}}>
      <Press
        testID="hero-story"
        accessibilityRole="button"
        accessibilityLabel={story.title}
        onPress={() => h.nav.push({name: "story", storyId: story.story_id})}
        style={{height: 250, overflow: "hidden"}}>
        <HeroArt base={glyphFor("experience", card.name, card.slug).bg} coverUrl={iconUrlOf(story.cover_url)} />
        <Text style={[hubType.section, {position: "absolute", left: 16, top: 14, color: c.white, opacity: 0.78}]}>{STORY_KICKER}</Text>
        <View style={{position: "absolute", left: 16, right: 16, bottom: 15}}>
          <HeroTitle title={story.title} subtitle={story.subtitle ?? ""} />
        </View>
      </Press>
      <Press
        testID="hero-experience"
        accessibilityRole="button"
        accessibilityLabel={card.name}
        onPress={() => h.nav.push({name: "market-experience", slug: card.slug})}
        style={{flexDirection: "row", alignItems: "center", gap: 11, paddingVertical: 12, paddingHorizontal: 14}}>
        <ExperienceIcon name={card.name} slug={card.slug} size={38} iconUrl={iconUrlOf(card.icon_url)} />
        <View style={{flex: 1, minWidth: 0}}>
          <Text style={[hubType.row, {color: c.ink}]}>{card.name}</Text>
          <View style={{marginTop: 2, flexDirection: "row", alignItems: "center", flexWrap: "wrap"}}>
            <Text style={[hubType.meta, {color: c.weak}]}>{[modeLabel(card.mode), ...(card.categories ?? [])].join(" · ")} · </Text>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`开发者 ${card.developer.name}`}
              hitSlop={8}
              onPress={() => h.nav.push({name: "developer", developerId: card.developer.developer_id})}>
              <Text style={[hubType.meta, {color: c.devInk}]}>@{card.developer.name}</Text>
            </Pressable>
          </View>
        </View>
        <InstallState card={card} installer={installer} variant="solid" testID="hero-install" />
      </Press>
    </View>
  )
}

/** 搜索：跨 Experience 和 App（MKSearch）；都没有时 P1SearchEmpty. */
function SearchResults({
  hub: h,
  query,
  cards,
  apps,
  installer,
  error,
  onRetry,
}: {
  hub: Hub
  query: string
  cards?: MarketCard[]
  apps: {id: string; name: string; summary: string}[]
  installer: Installer
  error?: ApiError
  onRetry(): void
}) {
  if (error) return <EmptyState title={requestError(error).title} body={requestError(error).body} action="重试" onAction={onRetry} />
  if (!cards) return null
  if (!cards.length && !apps.length)
    return (
      <FadeIn deps={[query]} style={{paddingTop: 70, paddingHorizontal: 20, alignItems: "center"}}>
        <Text testID="search-empty" style={{fontSize: 17, fontWeight: "600", letterSpacing: -0.25, lineHeight: 24, color: c.ink, textAlign: "center"}}>
          没找到「{query}」
        </Text>
        <Text style={{marginTop: 8, fontSize: 13, lineHeight: 22, color: c.sec, textAlign: "center"}}>
          换个说法试试，说说你想让它替你做什么。{"\n"}比如「水下帮我看深度」。
        </Text>
      </FadeIn>
    )
  return (
    <FadeIn deps={[query]}>
      {cards.length > 0 && (
        <>
          <SectionLabel title="Experience" right={`${cards.length} 个`} />
          {cards.map((card, i) => (
            <MarketRow
              key={card.slug}
              card={card}
              installer={installer}
              last={i === cards.length - 1}
              onPress={() => h.nav.push({name: "market-experience", slug: card.slug})}
            />
          ))}
        </>
      )}
      {apps.length > 0 && (
        <>
          {cards.length > 0 && <Gap h={24} />}
          <SectionLabel title={cards.length ? "在 Apps 里还有" : "Apps"} right={`${apps.length} 个`} />
          {apps.map((app, i) => (
            <AppRow key={app.id} app={app} size={44} last={i === apps.length - 1} onOpen={() => h.nav.push({name: "app", appId: app.id})} />
          ))}
        </>
      )}
    </FadeIn>
  )
}
