import {requestError} from "../../data/request-error"
import React, {useState} from "react"
import {Image, Pressable, ScrollView, Share, Text, View, type StyleProp, type TextStyle} from "react-native"
import {BackArrow, CheckGlyph, EmptyState, FadeIn, ShareGlyph, num, serif} from "../../components/primitives"
import {ago, clock, dayLabel, formatName, timelineRows, timelineSpan} from "../../data/format"
import {useQuery} from "../../data/store"
import type {Entry, ListBody, MetricBody, OutputBlock, OutputSummary, Reader as ReaderData} from "../../data/types"
import {archivo, hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
type Cited = ReaderData["cited"]
type TimelineItem = {at: number; title: string; text?: string; cites?: string[]}
type TimelineRow = {item: TimelineItem; index: number; day?: string}

// ------------------------------------------------------------------ helpers (tested)
/** Reader presentation only: newest first, with source indexes and records intact. */
export function timelinePresentation<T extends {at: number}>(items: readonly T[]) {
  const ordered = items.map((item, index) => ({item, index})).sort((a, b) => b.item.at - a.item.at || a.index - b.index)
  const newestFirst = ordered.map(({item}) => item)
  return {
    rows: timelineRows(newestFirst).map((row, position) => ({...row, index: ordered[position].index})),
    span: timelineSpan([...newestFirst].reverse()),
  }
}
/** List: done items sink to the bottom, each half keeps its order. `done` overrides by index. */
export function sortListItems<T extends {done?: boolean}>(items: T[], done: Record<number, boolean> = {}) {
  const rows = items.map((item, index) => ({item, index, done: done[index] ?? !!item.done}))
  return [...rows.filter((r) => !r.done), ...rows.filter((r) => r.done)]
}
/** Timeline detail: newline-separated 「它做了什么：…」 pairs; a line without a key is a plain value. */
export function parseDetail(text?: string): {key?: string; value: string}[] {
  if (!text) return []
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^([^：:]{1,12})[：:]\s*(.+)$/)
      return m ? {key: m[1], value: m[2]} : {value: line}
    })
}
const fmtNumber = (v: number) => String(Math.round(v * 10) / 10)
/** 每天平均 5.4 小时 / 最长一次连续 3 小时 10 分 / 有 2 天没戴 */
export function metricLine(m: {label: string; value: number; unit?: string}) {
  const days = m.label.match(/^(.+)的天数$/)
  if (days && (m.unit ?? "天") === "天") return `有 ${fmtNumber(m.value)} 天${days[1]}`
  if (m.unit === "分钟" && m.value >= 60) {
    const h = Math.floor(m.value / 60)
    const min = Math.round(m.value % 60)
    return `${m.label} ${h} 小时${min ? ` ${min} 分` : ""}`
  }
  return `${m.label} ${fmtNumber(m.value)}${m.unit ? ` ${m.unit}` : ""}`
}
const weekdays = ["日", "一", "二", "三", "四", "五", "六"]
const superscript = (n: number) => String(n).replace(/\d/g, (d) => "⁰¹²³⁴⁵⁶⁷⁸⁹"[Number(d)])

/**
 * Reader：白纸页，按格式排版。有依据（cites）的段落可以点，底部弹卡列出它引用的材料；
 * 材料被删了显示「依据已删除」。
 */
export function Reader({route}: {route: HubRoute}) {
  const h = useHub()
  const outputId = route.name === "reader" ? route.outputId : ""
  const reader = useQuery(`asset:${outputId}`, (s) => s.api.asset(outputId))
  // ReaderView has no created_at / list summary: take them from the Assets list.
  const list = useQuery("assets:all", (s) => s.api.assets())
  const summary = list.data?.items.find((i) => i.output_id === outputId)
  const data = reader.data
  const from = (route.name === "reader" && route.from) || data?.experience.name || "Assets"
  return (
    <View style={{flex: 1}} testID="reader">
      <View style={{paddingTop: 2, paddingBottom: 12, paddingHorizontal: 20, flexDirection: "row", alignItems: "center", gap: 8}}>
        <Pressable
          testID="back"
          accessibilityRole="button"
          accessibilityLabel={`返回${from}`}
          hitSlop={12}
          onPress={h.nav.back}
          style={{flexDirection: "row", alignItems: "center", gap: 4, flex: 1, minHeight: 28}}>
          <BackArrow />
          <Text style={{fontSize: 15, color: c.accent}}>{from}</Text>
        </Pressable>
        {data && (
          <Pressable
            testID="reader-share"
            accessibilityRole="button"
            accessibilityLabel="分享"
            hitSlop={12}
            onPress={() => void Share.share({title: data.output.title, message: data.output.title}).catch(() => {})}>
            <ShareGlyph />
          </Pressable>
        )}
      </View>
      <View style={{flex: 1, backgroundColor: c.card}}>
        {reader.error && !data ? (
          <EmptyState
            title={reader.error.code === "not_found" ? "这份产出已经删掉了" : requestError(reader.error).title}
            body={reader.error.code === "not_found" ? undefined : requestError(reader.error).body}
            action={reader.error.code === "not_found" ? `返回${from}` : "重试"}
            onAction={reader.error.code === "not_found" ? h.nav.back : () => void reader.reload()}
          />
        ) : data ? (
          <FadeIn style={{flex: 1}}>
            <Paper hub={h} data={data} summary={summary} />
          </FadeIn>
        ) : null}
      </View>
    </View>
  )
}

function Paper({hub: h, data, summary}: {hub: Hub; data: ReaderData; summary?: OutputSummary}) {
  const out = data.output
  const exp = data.experience.name
  const at = summary?.created_at ?? out.period?.to
  const openCites = (ids?: string[]) => ids?.length && openEvidence(h, ids, data.cited)
  let meta = exp
  let body: React.ReactNode = null
  switch (out.format) {
    case "report":
      meta = at ? `${ago(at)} · ${exp}` : exp
      body = <ReportBody sections={out.body.sections} cited={data.cited} onCites={openCites} />
      break
    case "timeline": {
      const items = out.body.items
      const n = summary?.summary ?? out.summary ?? `${items.length} 条`
      const {rows, span} = timelinePresentation(items)
      meta = [n, span, exp].filter(Boolean).join(" · ")
      body = <TimelineBody rows={rows} onCites={openCites} />
      break
    }
    case "list": {
      const items = out.body.items
      meta = `${items.length} 条 · ${items.filter((i) => i.done).length} 条已完成 · ${exp}`
      body = <ListBodyView key={data.output_id} items={items} experience={exp} onCites={openCites} />
      break
    }
    case "metric":
      meta = [out.summary ?? summary?.summary, exp].filter(Boolean).join(" · ")
      body = <MetricBodyView metrics={out.body.metrics} onCites={openCites} />
      break
    case "gallery": {
      const n = out.body.items.length
      meta = [`${n} 张`, at ? dayLabel(at) : "", exp].filter(Boolean).join(" · ")
      body = <GalleryBody items={out.body.items} cited={data.cited} />
      break
    }
    case "document":
      meta = at ? `${exp} · ${ago(at)}` : exp
      body = <DocumentBody blocks={out.body.blocks} cited={data.cited} onCites={openCites} />
      break
  }
  const pad = out.format === "gallery" ? 20 : 26
  return (
    <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{paddingHorizontal: pad, paddingTop: pad, paddingBottom: 48}}>
      <Text style={[hubType.section, archivo(600), {color: c.weak}]}>{formatName[out.format].toUpperCase()}</Text>
      <Text accessibilityRole="header" style={{marginTop: 9, fontFamily: serif, fontSize: 29, fontWeight: "600", letterSpacing: -0.58, lineHeight: 36, color: c.ink}}>
        {out.title}
      </Text>
      <Text style={[hubType.meta, numeric, {marginTop: 8, color: c.weak}]}>{num(meta)}</Text>
      <View style={{height: 1, backgroundColor: c.line, marginVertical: 20}} />
      {body}
    </ScrollView>
  )
}

// ------------------------------------------------------------------ cites
type OnCites = (ids?: string[]) => void
/** Tappable when it has cites: a quiet superscript count after the text, the sheet on tap. */
function Cite({ids, onCites, children, testID}: React.PropsWithChildren<{ids?: string[]; onCites: OnCites; testID?: string}>) {
  if (!ids?.length) return <>{children}</>
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityHint="看依据" onPress={() => onCites(ids)}>
      {({pressed}) => <View style={{opacity: pressed ? 0.6 : 1}}>{children}</View>}
    </Pressable>
  )
}
const Mark = ({ids}: {ids?: string[]}) =>
  ids?.length ? <Text style={{color: c.weak, fontSize: 13}}>{` ${superscript(ids.length)}`}</Text> : null

function openEvidence(h: Hub, ids: string[], cited: Cited) {
  h.overlay.sheet(() => (
    <View testID="evidence-sheet">
      <Text style={[hubType.sheetTitle, {color: c.ink}]}>依据</Text>
      <Text style={[hubType.meta, {marginTop: 4, color: c.weak}]}>这一段是从下面 {ids.length} 条材料里得出的</Text>
      <View style={{marginTop: 14}}>
        {ids.map((id, i) => (
          <EvidenceRow key={id} entry={cited[id]} last={i === ids.length - 1} />
        ))}
      </View>
    </View>
  ))
}
function EvidenceRow({entry, last}: {entry: Entry | null | undefined; last: boolean}) {
  const line = {paddingVertical: 12, borderBottomWidth: last ? 0 : hub.size.hairline, borderBottomColor: c.line}
  if (!entry) return <Text style={[line, {fontSize: 14, color: c.weak}]}>依据已删除</Text>
  const when = entry.created_at ? `${dayLabel(entry.created_at)} ${clock(entry.created_at)}` : ""
  let text = ""
  let meta = ""
  if (entry.kind === "event" && entry.event) {
    text = entry.event.description ?? entry.event.subscription_id
    meta = [entry.event.confidence !== undefined ? `把握 ${Math.round(entry.event.confidence * 100)}%` : "", when].filter(Boolean).join(" · ")
  } else if (entry.kind === "evidence" && entry.evidence) {
    const ev = entry.evidence
    if (ev.kind === "transcript") {
      text = `「${ev.text ?? ""}」`
      meta = ["原话", ...(entry.tags ?? []), when].filter(Boolean).join(" · ")
    } else
      return (
        <View style={[line, {flexDirection: "row", gap: 12, alignItems: "center"}]}>
          <Tile uri={ev.data_base64 ? `data:${ev.mime ?? "image/jpeg"};base64,${ev.data_base64}` : undefined} size={56} />
          <Text style={[hubType.meta, {color: c.weak}]}>{["画面", when].filter(Boolean).join(" · ")}</Text>
        </View>
      )
  } else if (entry.kind === "note") {
    text = entry.text ?? ""
    meta = ["笔记", when].filter(Boolean).join(" · ")
  } else if (entry.kind === "image") {
    return (
      <View style={[line, {flexDirection: "row", gap: 12, alignItems: "center"}]}>
        <Tile uri={imageUri(entry)} size={56} />
        <Text style={[hubType.meta, {color: c.weak}]}>{["图片", when].filter(Boolean).join(" · ")}</Text>
      </View>
    )
  }
  return (
    <View style={line}>
      <Text style={{fontSize: 15, lineHeight: 24, color: c.ink}}>{text}</Text>
      {!!meta && <Text style={[hubType.meta, numeric, {marginTop: 3, color: c.weak}]}>{num(meta)}</Text>}
    </View>
  )
}
const imageUri = (entry?: Entry | null) =>
  entry?.image?.data_base64 ? `data:${entry.image.mime};base64,${entry.image.data_base64}` : undefined
/** An image entry as a solid tile (the fixtures carry 1×1 PNGs). */
function Tile({uri, size, aspect = 1, radius = 8}: {uri?: string; size?: number; aspect?: number; radius?: number}) {
  return (
    <View style={[{borderRadius: radius, overflow: "hidden", backgroundColor: c.fill2}, size ? {width: size, height: size} : {width: "100%", aspectRatio: aspect}]}>
      {!!uri && <Image source={{uri}} resizeMode="cover" style={{width: "100%", height: "100%"}} />}
    </View>
  )
}

// ------------------------------------------------------------------ blocks (Report / Document)
const label = (text: string, style?: StyleProp<TextStyle>) => (
  <Text style={[hubType.section, {color: c.weak, paddingBottom: 4}, style]}>{text}</Text>
)
function Blocks({blocks, cited, onCites, size = "report"}: {blocks: OutputBlock[]; cited: Cited; onCites: OnCites; size?: "report" | "document"}) {
  const para: TextStyle = size === "document" ? {fontSize: 16, lineHeight: 31, color: c.ink} : {fontSize: 15, lineHeight: 27, color: c.ink}
  const metrics = blocks.filter((b) => b.type === "metric") as Extract<OutputBlock, {type: "metric"}>[]
  return (
    <>
      {blocks.map((b, i) => {
        const top = i === 0 ? 0 : size === "document" ? 18 : 10
        switch (b.type) {
          case "heading":
            return <View key={i} style={{marginTop: i ? 18 : 0}}>{label(b.text)}</View>
          case "paragraph":
            return (
              <View key={i} style={{marginTop: top}}>
                <Cite ids={b.cites} onCites={onCites} testID={`cite-p${i}`}>
                  <Text style={para}>
                    {b.text}
                    <Mark ids={b.cites} />
                  </Text>
                </Cite>
              </View>
            )
          case "bullets":
            return (
              <View key={i} style={{marginTop: i ? 4 : 0}}>
                {b.items.map((item, j) => (
                  <Cite key={j} ids={item.cites} onCites={onCites}>
                    <View style={{flexDirection: "row", gap: 9, paddingVertical: 6}}>
                      <View style={{width: 4, height: 4, borderRadius: 2, backgroundColor: c.weak, marginTop: 11}} />
                      <Text style={{flex: 1, fontSize: 15, lineHeight: 25.5, color: c.ink}}>
                        {item.text}
                        <Mark ids={item.cites} />
                      </Text>
                    </View>
                  </Cite>
                ))}
              </View>
            )
          case "quote":
            return (
              <View key={i} style={{marginTop: top + 4}}>
                <Cite ids={b.cites} onCites={onCites}>
                  <View style={{borderLeftWidth: 2, borderLeftColor: c.fill, paddingLeft: 14, paddingVertical: 2}}>
                    <Text style={{fontFamily: serif, fontSize: 16, lineHeight: 28, color: c.sec}}>
                      「{b.text}」
                      <Mark ids={b.cites} />
                    </Text>
                  </View>
                </Cite>
              </View>
            )
          case "image": {
            const entry = cited[b.entry_id]
            const img = entry?.image
            return (
              <View key={i} style={{marginTop: top + 6}}>
                {entry === null ? (
                  <View style={{borderRadius: 8, backgroundColor: c.fill2, paddingVertical: 28, alignItems: "center"}}>
                    <Text style={[hubType.meta, {color: c.weak}]}>依据已删除</Text>
                  </View>
                ) : (
                  <Tile uri={imageUri(entry)} aspect={img && img.height ? img.width / img.height : 1.6} />
                )}
                {!!b.caption && <Text style={[hubType.meta, {marginTop: 8, color: c.weak}]}>{b.caption}</Text>}
              </View>
            )
          }
          case "metric": {
            const first = metrics[0] === b
            const max = b.max ?? Math.max(...metrics.map((m) => m.max ?? m.value), 1)
            const min = b.min ?? 0
            const share = Math.max(0, Math.min(1, (b.value - min) / (max - min || 1)))
            return (
              <View key={i} style={{marginTop: first ? top : 12}}>
                <Cite ids={b.cites} onCites={onCites}>
                  <View style={{flexDirection: "row", alignItems: "baseline"}}>
                    <Text style={{flex: 1, fontSize: 14, lineHeight: 22, color: c.ink}}>
                      {b.label}
                      <Mark ids={b.cites} />
                    </Text>
                    <Text style={[{fontSize: 14, color: c.sec}, numeric]}>
                      {fmtNumber(b.value)}
                      {b.unit ? ` ${b.unit}` : ""}
                    </Text>
                  </View>
                  <View style={{marginTop: 6, height: 6, borderRadius: 3, backgroundColor: c.fill2, overflow: "hidden"}}>
                    <View style={{width: `${share * 100}%`, height: 6, borderRadius: 3, backgroundColor: c.sec}} />
                  </View>
                </Cite>
              </View>
            )
          }
          default:
            return null
        }
      })}
    </>
  )
}

function ReportBody({sections, cited, onCites}: {sections: {heading: string; blocks: OutputBlock[]}[]; cited: Cited; onCites: OnCites}) {
  return (
    <>
      {sections.map((s, i) => {
        // The opening summary reads as the lead paragraph, without a label (RDReport).
        const lead = i === 0 && /^(概要|摘要|总述|总结)$/.test(s.heading)
        return (
          <View key={i} style={{marginTop: i === 0 ? 0 : i === 1 ? 22 : 18}}>
            {!lead && label(s.heading, {paddingBottom: s.blocks[0]?.type === "paragraph" ? 6 : 4})}
            <Blocks blocks={s.blocks} cited={cited} onCites={onCites} />
          </View>
        )
      })}
    </>
  )
}

function DocumentBody({blocks, cited, onCites}: {blocks: OutputBlock[]; cited: Cited; onCites: OnCites}) {
  return (
    <>
      <Blocks blocks={blocks} cited={cited} onCites={onCites} size="document" />
      <View style={{height: 1, backgroundColor: c.line, marginTop: 26, marginBottom: 14}} />
      <Text style={{fontSize: 12, lineHeight: 21, color: c.weak}}>
        Document 是它写给你的长文原文，Report 是结构化的摘要。两个都只读——它发给你，你不改它。
      </Text>
    </>
  )
}

// ------------------------------------------------------------------ Timeline
function TimelineBody({rows, onCites}: {rows: TimelineRow[]; onCites: OnCites}) {
  return (
    <>
      {rows.map(({item, index: i, day}, position) => {
        const detail = parseDetail(item.text)
        return (
          <React.Fragment key={i}>
            {day && <Text accessibilityRole="header" testID={`timeline-day-${i}`} style={{fontSize: 12, color: c.weak, paddingBottom: 12, paddingTop: position ? 8 : 0}}>{day}</Text>}
            <View style={{flexDirection: "row", gap: 13}}>
              <Text style={[{width: 44, textAlign: "right", fontSize: 12, lineHeight: 17, paddingTop: 2, color: c.weak}, numeric]}>{clock(item.at)}</Text>
              <View style={{width: 1, backgroundColor: c.line}}>
                <View style={{position: "absolute", left: -3, top: 7, width: 7, height: 7, borderRadius: 3.5, backgroundColor: c.chevron}} />
              </View>
              <View style={{flex: 1, minWidth: 0, paddingBottom: 18}}>
                <Cite ids={item.cites} onCites={onCites} testID={`cite-t${i}`}>
                  <Text style={{fontSize: 15, lineHeight: 24, color: c.ink}}>
                    {item.title}
                    <Mark ids={item.cites} />
                  </Text>
                </Cite>
                {detail.length > 0 && (
                  <View style={{marginTop: 9, backgroundColor: c.bg, borderRadius: 12, paddingVertical: 8, paddingHorizontal: 13}}>
                    {detail.map((d, j) => (
                      <View key={j} style={{paddingVertical: 7}}>
                        {!!d.key && <Text style={{fontSize: 11, fontWeight: "600", letterSpacing: 0.66, color: c.weak}}>{d.key}</Text>}
                        <Text style={{marginTop: d.key ? 3 : 0, fontSize: 13, lineHeight: 21, color: c.ink}}>{d.value}</Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            </View>
          </React.Fragment>
        )
      })}
    </>
  )
}

// ------------------------------------------------------------------ List
function ListBodyView({items, experience, onCites}: {items: ListBody["items"]; experience: string; onCites: OnCites}) {
  const [done, setDone] = useState<Record<number, boolean>>({})
  const rows = sortListItems(items, done)
  return (
    <>
      <FadeIn deps={[JSON.stringify(done)]}>
        {rows.map(({item, index, done: isDone}) => (
          <View key={index} style={{flexDirection: "row", gap: 12, paddingVertical: 11, borderBottomWidth: hub.size.hairline, borderBottomColor: c.line}}>
            <Pressable
              testID={`todo-${index}`}
              accessibilityRole="checkbox"
              accessibilityState={{checked: isDone}}
              accessibilityLabel={item.text}
              hitSlop={10}
              onPress={() => setDone((d) => ({...d, [index]: !isDone}))}
              style={{
                width: 19,
                height: 19,
                marginTop: 2,
                borderRadius: 9.5,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: isDone ? c.accent : "transparent",
                borderWidth: isDone ? 0 : 1.6,
                borderColor: c.chevron,
              }}>
              {isDone && <CheckGlyph />}
            </Pressable>
            <View style={{flex: 1, minWidth: 0}}>
              <Cite ids={item.cites} onCites={onCites}>
                <Text style={{fontSize: 15, lineHeight: 22.5, color: isDone ? c.weak : c.ink}}>
                  {item.text}
                  <Mark ids={item.cites} />
                </Text>
              </Cite>
              {!!item.note && <Text style={[hubType.meta, {marginTop: 3, color: c.weak}]}>{item.note}</Text>}
            </View>
          </View>
        ))}
      </FadeIn>
      <Text style={{paddingTop: 18, fontSize: 12, lineHeight: 20, color: c.weak}}>
        勾掉的会沉到底部。这一条 List 是{experience}生成的，你改了它也认。
      </Text>
    </>
  )
}

// ------------------------------------------------------------------ Metric
function MetricBodyView({metrics, onCites}: {metrics: MetricBody["metrics"]; onCites: OnCites}) {
  const [head, ...rest] = metrics
  if (!head) return null
  const delta = rest[0] && /^比/.test(rest[0].label) ? rest[0] : undefined
  const lines = delta ? rest.slice(1) : rest
  const series = head.series ?? []
  const top = Math.max(...series.map((s) => s.value), 0)
  const maxAt = series.findIndex((s) => s.value === top)
  return (
    <>
      <Cite ids={head.cites} onCites={onCites}>
        <Text style={[hubType.section, {color: c.weak}]}>
          {head.label}
          <Mark ids={head.cites} />
        </Text>
        <View style={{marginTop: 10, flexDirection: "row", alignItems: "baseline", gap: 7}}>
          <Text style={[{fontSize: 56, letterSpacing: -1.68, lineHeight: 58, color: c.ink}, numeric, archivo(400)]}>{fmtNumber(head.value)}</Text>
          {!!head.unit && <Text style={{fontSize: 15, color: c.sec}}>{head.unit}</Text>}
          <View style={{flex: 1}} />
          {delta && (
            <Text style={[hubType.meta, numeric, {color: c.weak}]}>
              {delta.label} {fmtNumber(delta.value)}
            </Text>
          )}
        </View>
      </Cite>
      {series.length > 0 && (
        <>
          <View style={{marginTop: 26, flexDirection: "row", gap: 7, alignItems: "flex-end"}}>
            {series.map((s, i) => (
              <View key={i} style={{flex: 1, alignItems: "center", gap: 7}}>
                <View style={{width: "100%", height: 104, justifyContent: "flex-end"}}>
                  <View
                    style={{
                      width: "100%",
                      height: `${Math.max(top ? (s.value / top) * 100 : 0, 2)}%`,
                      borderRadius: 5,
                      backgroundColor: i === maxAt && top ? c.accent : c.switchOff,
                    }}
                  />
                </View>
                <Text style={{fontSize: 11, color: c.weak}}>{weekdays[new Date(s.at).getDay()]}</Text>
              </View>
            ))}
          </View>
          <Text style={[{marginTop: 6, textAlign: "right", fontSize: 11, color: c.weak}, numeric]}>{fmtNumber(top)}h</Text>
        </>
      )}
      {lines.length > 0 && (
        <>
          <View style={{height: 1, backgroundColor: c.line, marginTop: 22, marginBottom: 16}} />
          {lines.map((m, i) => (
            <Cite key={i} ids={m.cites} onCites={onCites}>
              <Text style={[{fontSize: 14, lineHeight: 28, color: c.ink}, numeric]}>
                {metricLine(m)}
                <Mark ids={m.cites} />
              </Text>
            </Cite>
          ))}
        </>
      )}
    </>
  )
}

// ------------------------------------------------------------------ Gallery
function GalleryBody({items, cited}: {items: {entry_id: string; caption?: string}[]; cited: Cited}) {
  const groups: {caption?: string; ids: string[]}[] = []
  for (const item of items) {
    const last = groups.at(-1)
    if (last && last.caption === item.caption) last.ids.push(item.entry_id)
    else groups.push({caption: item.caption, ids: [item.entry_id]})
  }
  const [w, setW] = useState(0)
  const side = w ? (w - 10) / 3 : 0
  return (
    <View onLayout={(e) => setW(e.nativeEvent.layout.width)}>
      {groups.map((g, gi) => (
        <View key={gi} style={{marginTop: gi ? 22 : 0}}>
          {!!g.caption && (
            <Text style={[hubType.section, numeric, {color: c.weak, paddingBottom: 9}]}>
              {g.caption} · {g.ids.length} 张
            </Text>
          )}
          <View style={{flexDirection: "row", flexWrap: "wrap", gap: 5}}>
            {!!side &&
              g.ids.map((id) =>
                cited[id] === null ? (
                  <View key={id} style={{width: side, height: side, borderRadius: 8, backgroundColor: c.fill2, alignItems: "center", justifyContent: "center"}}>
                    <Text style={{fontSize: 11, color: c.weak}}>依据已删除</Text>
                  </View>
                ) : (
                  <View key={id} style={{width: side}}>
                    <Tile uri={imageUri(cited[id])} />
                  </View>
                ),
              )}
          </View>
        </View>
      ))}
    </View>
  )
}
