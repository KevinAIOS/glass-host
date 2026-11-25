import {requestError} from "../../data/request-error"
import React, {useEffect, useRef, useState} from "react"
import {Animated, Share, Text, View} from "react-native"
import {curve, duration, fade, useReducedMotion} from "../../components/motion"
import {
  BigTitle,
  Chevron,
  Chips,
  EmptyState,
  FadeIn,
  Gap,
  IconTile,
  ListRow,
  Page,
  Press,
  SearchBox,
  SectionLabel,
  glyphFor,
} from "../../components/primitives"
import {AccountAvatar} from "../AccountAvatar"
import {hubMedia} from "../../data/media-host"
import {mediaSummary, useMedia} from "../../data/media"
import {clock, dayLabel, formatName} from "../../data/format"
import {highlightSegments} from "../../data/highlight"
import {useQuery} from "../../data/store"
import type {OutputFormat, OutputSummary} from "../../data/types"
import {taskItemsLine, type TaskDelivery, type TaskSummary} from "../../data/tasks"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
// Task: what 可乐's background handed over, grouped by task (data/tasks.ts).
const chipNames = ["全部", "Task", "Gallery", "Document", "Report", "Timeline", "List", "Metric"]
const chipFormat: Record<string, OutputFormat | undefined> = {
  Gallery: "gallery",
  Document: "document",
  Report: "report",
  Timeline: "timeline",
  List: "list",
  Metric: "metric",
}

// ------------------------------------------------------------------ helpers (tested)
/** Rows grouped under 今天 / 昨天 / 9 月 17 日, newest first. */
export function groupByDay<T extends {created_at: number}>(items: T[], now = Date.now()): {day: string; items: T[]}[] {
  const groups: {day: string; items: T[]}[] = []
  for (const item of [...items].sort((a, b) => b.created_at - a.created_at)) {
    const day = dayLabel(item.created_at, now)
    const last = groups.at(-1)
    if (last?.day === day) last.items.push(item)
    else groups.push({day, items: [item]})
  }
  return groups
}
/** A summary that is a time or a span (15:08, 7 天, 2 小时) is not a count; it stays out of the title. */
const timeLike = /^(\d{1,2}:\d{2}|\d+(\.\d+)?\s*(天|小时|分钟|分|秒|周|个月|年)|刚刚|今天|昨天|\d+\s*月)|前$/
/** 待办 · 5 条 / 会上的白板 · 15 张 / 设计评审纪要. A Timeline's count lives in its Reader meta. */
export function assetTitle(item: Pick<OutputSummary, "title" | "summary" | "format">) {
  const s = item.summary?.trim()
  if (!s || item.format === "timeline" || timeLike.test(s)) return item.title
  return `${item.title} · ${s}`
}
/** Report · 会议理解 · 15:08 (search results show the day instead of the clock). */
export function assetMeta(item: OutputSummary, when: "clock" | "day" = "clock", now = Date.now()) {
  const at = when === "clock" ? clock(item.created_at) : dayLabel(item.created_at, now)
  return `${formatName[item.format]} · ${item.experience.name} · ${at}`
}
const glyphOf = (item: OutputSummary) => glyphFor("format", item.experience.name === "相机" ? "相机" : formatName[item.format])

/**
 * Assets（tab 根）：搜索、相机胶卷、按格式筛、按天分组的产出。
 * 长按一条：分享 / 删除；删掉的一条先淡出（快档）、再收起（标准档）。
 */
export function Assets(_props: {route: HubRoute}) {
  const h = useHub()
  const [chip, setChip] = useState("全部")
  const [searching, setSearching] = useState(false)
  const [q, setQ] = useState("")
  return (
    <View style={{flex: 1}} testID="assets">
      <BigTitle title="Assets" right={<AccountAvatar onPress={h.nav.openAccount} />} />
      <View style={{paddingHorizontal: hub.space.page, paddingBottom: 16}}>
        <SearchBox
          testID="assets-search"
          placeholder="搜索你的产出"
          value={q}
          onChangeText={setQ}
          onFocus={() => setSearching(true)}
          onCancel={
            searching
              ? () => {
                  setQ("")
                  setSearching(false)
                }
              : undefined
          }
        />
      </View>
      {searching ? <SearchResults hub={h} q={q.trim()} /> : <Browse hub={h} chip={chip} onChip={setChip} />}
    </View>
  )
}

function Browse({hub: h, chip, onChip}: {hub: Hub; chip: string; onChip(chip: string): void}) {
  const format = chipFormat[chip]
  // Task hand-overs sit in 全部 by time; the Task chip groups them by task.
  const handovers = useQuery("tasks:deliveries", (s) =>
    s.api.taskDeliveries ? s.api.taskDeliveries() : Promise.resolve({deliveries: [] as TaskDelivery[]}))
  const all = useQuery("assets:all", (s) => s.api.assets())
  const list = useQuery(`assets:${format ?? "all"}`, (s) => s.api.assets(format ? {format} : {}))
  // Keep the last list on screen while the next filter loads, then fade the new one in place.
  const shown = useRef<{chip: string; items: OutputSummary[]} | undefined>(undefined)
  if (list.data) shown.current = {chip, items: list.data.items}
  const [ghosts, setGhosts] = useState<Record<string, OutputSummary>>({})
  const [gone, setGone] = useState<Set<string>>(() => new Set())

  if (!all.data && !all.error && !shown.current) return <AssetsSkeleton />

  // 连不上网: nothing cached to show, so say so and offer to try again.
  if (!all.data && all.error && !shown.current)
    return (
      <Page testID="assets-offline">
        <EmptyState
          title={requestError(all.error).title}
          body={requestError(all.error).body}
          action="重试"
          onAction={() => {
            void all.reload()
            void list.reload()
          }}
        />
      </Page>
    )

  if (all.data && !all.data.items.length && !Object.keys(ghosts).length && chip !== "Task"
      && !(handovers.data?.deliveries.length))
    return (
      <Page testID="assets-empty">
        <Text style={{paddingTop: 18, paddingHorizontal: 4, fontSize: 15, lineHeight: 27, color: c.sec}}>
          还没有东西落下来。Experience 替你做完的事——纪要、清单、它替你拍的照片——都会出现在这里。
        </Text>
      </Page>
    )

  const base = shown.current?.items ?? []
  const merged = [...base, ...Object.values(ghosts).filter((g) => !base.some((b) => b.output_id === g.output_id))]
    .filter((item) => !gone.has(item.output_id))
    .filter((item) => !format || item.format === format)
  const rows: Row[] = [
    ...merged.map((item) => ({kind: "output" as const, created_at: item.created_at, item})),
    ...(chip === "全部" ? (handovers.data?.deliveries ?? []).map((d) => ({kind: "task" as const, created_at: d.created_at, delivery: d})) : []),
  ]
  const groups = groupByDay(rows)
  const remove = (item: OutputSummary) =>
    h.act(async (confirmed) => {
      const result = await h.source().api.deleteAsset(item.output_id, confirmed)
      if (result.ok) setGhosts((g) => ({...g, [item.output_id]: item}))
      return result
    }, "danger")
  const onGone = (id: string) => {
    setGone((s) => new Set(s).add(id))
    setGhosts(({[id]: _drop, ...rest}) => rest)
  }
  return (
    <Page gutter={false} testID="assets-list">
      <View style={{paddingHorizontal: hub.space.page}}>
        <RollCard onPress={() => h.nav.push({name: "camera-roll"})} />
      </View>
      <Gap h={16} />
      <Chips items={chipNames} active={chip} onChange={onChip} />
      <Gap h={18} />
      <FadeIn deps={[shown.current?.chip, chip === "Task"]} style={{paddingHorizontal: hub.space.page}}>
        {chip === "Task" ? (
          <TaskList hub={h} />
        ) : shown.current && !groups.length ? (
          <Text style={[hubType.note, {color: c.weak, paddingHorizontal: 4}]}>还没有 {chip}。</Text>
        ) : (
          groups.map((g, gi) => (
            <View key={g.day} style={{marginTop: gi ? 22 : 0}}>
              <SectionLabel title={g.day} />
              {g.items.map((row, i) =>
                row.kind === "task" ? (
                  <HandoverRow key={row.delivery.delivery_id} hub={h} delivery={row.delivery} last={i === g.items.length - 1} />
                ) : (
                  <AssetRow
                    key={row.item.output_id}
                    hub={h}
                    item={row.item}
                    last={i === g.items.length - 1}
                    leaving={!!ghosts[row.item.output_id]}
                    onDelete={() => void remove(row.item)}
                    onGone={() => onGone(row.item.output_id)}
                  />
                ),
              )}
            </View>
          ))
        )}
      </FadeIn>
    </Page>
  )
}

type Row = {kind: "output"; created_at: number; item: OutputSummary} | {kind: "task"; created_at: number; delivery: TaskDelivery}

/** The Task chip: one row per task, the most recently updated first. */
function TaskList({hub: h}: {hub: Hub}) {
  const tasks = useQuery("tasks:list", (s) =>
    s.api.tasks ? s.api.tasks() : Promise.resolve({tasks: [] as TaskSummary[]}))
  const list = tasks.data?.tasks ?? []
  if (tasks.data && !list.length)
    return (
      <Text style={[hubType.note, {color: c.weak, paddingHorizontal: 4}]}>
        还没有 Task。让可乐替你查、整理或盯着的事，办好后会按事情放在这里。
      </Text>
    )
  return (
    <View testID="task-list">
      {list.map((task, i) => (
        <ListRow
          key={task.task_id}
          testID={`task-${task.task_id}`}
          title={<Text style={[hubType.row, {color: c.ink}]} numberOfLines={1}>{task.title}</Text>}
          meta={
            <Text style={[hubType.meta, numeric, {color: c.weak}]} numberOfLines={1}>
              {task.source} · {task.deliveries} 次交付 · {dayLabel(task.updated_at)}
            </Text>
          }
          left={<IconTile glyph={glyphFor("format", "Document")} size={44} />}
          last={i === list.length - 1}
          pad={[10, 4]}
          onPress={() => h.nav.push({name: "task", taskId: task.task_id})}
        />
      ))}
    </View>
  )
}

/** One hand-over in 全部: the task's name, what it carried; opens the task. */
function HandoverRow({hub: h, delivery, last}: {hub: Hub; delivery: TaskDelivery; last: boolean}) {
  return (
    <ListRow
      testID={`handover-${delivery.delivery_id}`}
      title={<Text style={[hubType.row, {color: c.ink}]} numberOfLines={1}>{delivery.task_title ?? "可乐交给你的事"}</Text>}
      meta={
        <Text style={[hubType.meta, numeric, {color: c.weak}]} numberOfLines={1}>
          Task · {delivery.source ?? "可乐"} · {taskItemsLine(delivery.items)} · {clock(delivery.created_at)}
        </Text>
      }
      left={<IconTile glyph={glyphFor("format", "Document")} size={44} />}
      last={last}
      pad={[10, 4]}
      onPress={() => delivery.task_id && h.nav.push({name: "task", taskId: delivery.task_id})}
    />
  )
}

function AssetsSkeleton() {
  const block = (width: number | `${number}%`, height: number, radius = 8) => (
    <View style={{width, height, borderRadius: radius, backgroundColor: c.fill, opacity: 0.55}} />
  )
  return (
    <Page gutter={false} testID="assets-loading">
      <View style={{paddingHorizontal: hub.space.page}} accessibilityLabel="正在加载产出">
        <View style={{height: 82, borderRadius: hub.radius.tile, backgroundColor: c.card, padding: 16, gap: 12}}>
          {block(116, 19)}
          {block(192, 13)}
        </View>
      </View>
      <Gap h={16} />
      <View style={{flexDirection: "row", gap: 8, paddingHorizontal: hub.space.page}}>
        {[70, 82, 92, 76].map((width, index) => <View key={index}>{block(width, 34, 18)}</View>)}
      </View>
      <Gap h={26} />
      <View style={{paddingHorizontal: hub.space.page, gap: 20}}>
        {block(64, 15)}
        {[0, 1, 2].map((index) => (
          <View key={index} style={{flexDirection: "row", alignItems: "center", gap: 14}}>
            {block(48, 48, 12)}
            <View style={{gap: 10}}>
              {block(index === 1 ? 172 : 208, 17)}
              {block(132, 13)}
            </View>
          </View>
        ))}
      </View>
    </Page>
  )
}

/** 「AIOS 拍的照片」入口：12 张照片 · 3 段视频 / 还没有 AIOS 拍的照片 */
export function rollCardLine(status: "loading" | "ready" | "error", items: Parameters<typeof mediaSummary>[0]) {
  if (status === "loading" && !items.length) return "正在读取…"
  if (status === "error" && !items.length) return "读不到手机里的照片"
  return items.length ? mediaSummary(items) : "还没有 AIOS 拍的照片"
}
function RollCard({onPress}: {onPress(): void}) {
  const media = useMedia(hubMedia)
  const line = rollCardLine(media.status, media.items)
  return (
    <Press
      testID="camera-roll-card"
      scale={false}
      accessibilityRole="button"
      accessibilityLabel="AIOS 拍的照片"
      onPress={onPress}
      style={{
        backgroundColor: c.card,
        borderRadius: hub.radius.tile,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 13,
        paddingHorizontal: 16,
      }}>
      <IconTile glyph={glyphFor("format", "相机")} size={38} />
      <View style={{flex: 1, minWidth: 0}}>
        <Text style={[hubType.row, {fontWeight: "600", color: c.ink}]}>AIOS 拍的照片</Text>
        <Text style={[hubType.meta, numeric, {marginTop: 3, color: c.weak}]} numberOfLines={1}>
          {line}
        </Text>
      </View>
      <Chevron />
    </Press>
  )
}

/** One output; long press → 分享 / 删除. When deleted it fades (fast), then collapses (standard). */
function AssetRow({
  hub: h,
  item,
  last,
  leaving,
  onDelete,
  onGone,
}: {
  hub: Hub
  item: OutputSummary
  last: boolean
  leaving: boolean
  onDelete(): void
  onGone(): void
}) {
  const ref = useRef<View>(null)
  const reduce = useReducedMotion()
  const opacity = useRef(new Animated.Value(1)).current
  const height = useRef(new Animated.Value(0)).current
  const measured = useRef<number | null>(null)
  const [collapsing, setCollapsing] = useState(false)
  useEffect(() => {
    if (!leaving) return
    fade(opacity, 0, duration.fast).start(() => {
      if (reduce || measured.current === null) return onGone()
      height.setValue(measured.current)
      setCollapsing(true)
      Animated.timing(height, {toValue: 0, duration: duration.standard, easing: curve, useNativeDriver: false}).start(() => onGone())
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving])
  const title = (
    <Text style={[hubType.row, {color: c.ink}]} numberOfLines={1} ellipsizeMode="tail">
      {item.title}
    </Text>
  )
  const tile = <IconTile glyph={glyphOf(item)} size={44} />
  const longPress = () =>
    ref.current?.measureInWindow(async (x, y, width, rowH) => {
      const value = await h.overlay.menu({
        anchor: {x: x - 8, y, width: width + 16, height: rowH},
        preview: <ListRow title={title} left={tile} right={null} last pad={[11, 12]} />,
        actions: [
          {label: "分享", value: "share"},
          {label: "删除", value: "delete", danger: true},
        ],
      })
      if (value === "share") void Share.share({title: item.title, message: item.title}).catch(() => {})
      if (value === "delete") onDelete()
    })
  return (
    <View ref={ref} collapsable={false} onLayout={(e) => (measured.current ??= e.nativeEvent.layout.height)}>
      <Animated.View style={[{opacity, overflow: "hidden"}, collapsing ? {height} : null]}>
        <ListRow
          testID={`asset-${item.output_id}`}
          title={title}
          accessibilityLabel={item.title}
          left={tile}
          last={last}
          pad={[10, 4]}
          onPress={() => h.nav.push({name: "reader", outputId: item.output_id, from: item.experience.name})}
          onLongPress={longPress}
        />
      </Animated.View>
    </View>
  )
}

/** The snippet with the hits in bold: the backend's `snippet` (search words around the hit), else the local one. */
export function Snippet({text, query}: {text: string; query: string}) {
  return (
    <Text testID="snippet" style={{marginTop: 6, fontSize: 12, lineHeight: 18.6, color: c.sec}} numberOfLines={2}>
      {highlightSegments(text, query).map((part, i) =>
        part.hit ? (
          <Text key={i} style={{fontWeight: "700", color: c.ink, backgroundColor: c.fill}}>
            {part.text}
          </Text>
        ) : (
          <Text key={i}>{part.text}</Text>
        ),
      )}
    </Text>
  )
}

/** 搜索：搜进正文，命中正文的那一条多一行引文，命中的词加粗。 */
function SearchResults({hub: h, q}: {hub: Hub; q: string}) {
  const [debounced, setDebounced] = useState(q)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 180)
    return () => clearTimeout(t)
  }, [q])
  const found = useQuery(debounced ? `assets:q:${debounced}` : null, (s) => s.api.assets({q: debounced}))
  const snippets = useQuery(debounced ? `assets:snippets:${debounced}` : null, (s) => s.extras.snippets(debounced))
  if (debounced && found.error && !found.data)
    return (
      <Page testID="assets-search-offline">
        <EmptyState title={requestError(found.error!).title} body={requestError(found.error!).body} action="重试" onAction={() => void found.reload()} />
      </Page>
    )
  if (!debounced || !found.data) return <View style={{flex: 1}} />
  const items = found.data.items
  if (!items.length)
    return (
      <Page>
        <EmptyState title={`没找到「${debounced}」`} body="换个说法试试，正文里的一句话也能搜到。" />
      </Page>
    )
  return (
    <Page testID="assets-results">
      <FadeIn deps={[debounced]}>
        <SectionLabel title={`${items.length} 条`} />
        {items.map((item, i) => {
          const quote = item.snippet ?? snippets.data?.[item.output_id]
          return (
            <Press
              key={item.output_id}
              testID={`result-${item.output_id}`}
              scale={false}
              accessibilityRole="button"
              onPress={() => h.nav.push({name: "reader", outputId: item.output_id, from: item.experience.name})}
              style={{
                flexDirection: "row",
                gap: 12,
                paddingVertical: 11,
                paddingHorizontal: 4,
                borderBottomWidth: i === items.length - 1 ? 0 : hub.size.hairline,
                borderBottomColor: c.line,
              }}>
              <IconTile glyph={glyphOf(item)} size={44} />
              <View style={{flex: 1, minWidth: 0}}>
                <Text style={[hubType.row, {color: c.ink}]}>{assetTitle(item)}</Text>
                <Text style={[hubType.meta, {marginTop: 2, color: c.weak}]}>{assetMeta(item, "day")}</Text>
                {!!quote && <Snippet text={quote} query={debounced} />}
              </View>
            </Press>
          )
        })}
      </FadeIn>
    </Page>
  )
}
