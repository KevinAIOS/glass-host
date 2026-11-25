import {OfflineBlock} from "../../components/OfflineBlock"
import {requestError} from "../../data/request-error"
import React, {useState} from "react"
import {Pressable, Text, View} from "react-native"
import {BigTitle, EmptyState, Gap, HubSwitch, NavBack, Page, Radio, RowHint, SectionLabel} from "../../components/primitives"
import {useInstalledExperiences} from "../../data/installed-display"
import {useEnabledFeedback} from "../../data/enabled-feedback"
import type {ExperienceRow, MyExperiences as MyExperiencesData} from "../../data/types"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
export const realtimeTip = "点右边的圆圈换开哪一个，点开着的那个就关掉。"
const cnCount = ["零", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"]
/** 「会议理解已经停下，记下的留在 Assets 里。」— the note under 实时 after a swap / turn-off. */
export const stoppedNote = (name: string) => `${name}已经停下，记下的留在 Assets 里。`
export const noneOnNote = (name: string, total: number) => `${cnCount[total] ?? total}个都没开。${stoppedNote(name)}`

/**
 * 我的 Experience：点名字进详情，右边是快捷开关。
 * 实时一次只能开一个，用单选圆圈；守候可以同时开，用开关（闲着的直接关，不问）。
 */
export function MyExperiences(_: {route: HubRoute}) {
  const h = useHub()
  const mine = useInstalledExperiences()
  const [note, setNote] = useState(realtimeTip)
  const data = mine.data
  const {on, run} = useEnabledFeedback([...(data?.realtime ?? []), ...(data?.guardian ?? [])], mine.cached)

  const tapRealtime = (row: ExperienceRow, list: ExperienceRow[]) => {
    const current = list.find(on)
    const value = current?.slug !== row.slug
    const source = h.source()
    run({slug: row.slug, realtime: true,
      values: Object.fromEntries(list.map(item => [item.slug, item.slug === row.slug && value])),
      action: (isCurrent, slug, enabled) => h.act(ok => {
        if (!isCurrent()) throw new Error("Experience display scope changed")
        return source.api.setEnabled(slug, enabled, ok)
      }, enabled ? "primary" : "strong"),
      after: result => {
        const previous = list.find(item => item.slug === result.previous)
        const stopped = list.find(item => item.slug === result.slug)
        if (!result.value && stopped) setNote(noneOnNote(stopped.name, list.length))
        else if (previous && previous.slug !== result.slug) setNote(stoppedNote(previous.name))
      },
    })
  }
  const toggleGuardian = (row: ExperienceRow, value: boolean) => {
    const source = h.source()
    run({slug: row.slug, values: {[row.slug]: value},
      action: (isCurrent, slug, enabled) => h.act(ok => {
        if (!isCurrent()) throw new Error("Experience display scope changed")
        return source.api.setEnabled(slug, enabled, ok)
      }, "strong")})
  }

  const count = data ? data.realtime.length + data.guardian.length : undefined
  return (
    <View style={{flex: 1}}>
      <NavBack label="现在" onPress={h.nav.back} />
      <Page gutter={false} testID="my-experiences">
        <BigTitle title="我的 Experience" />
        {count !== undefined && (
          <Text style={[hubType.meta, numeric, {color: c.weak, marginTop: -10, paddingBottom: 16, paddingHorizontal: hub.space.page}]}>
            {count ? `${count} 个 · 跟着你，不跟着设备` : "0 个"}
          </Text>
        )}
        <View style={{paddingHorizontal: hub.space.page}}>
          {mine.error && !data ? (
            <EmptyState title={requestError(mine.error!).title} body={requestError(mine.error!).body} action="重试" onAction={() => void mine.reload()} />
          ) : data && count === 0 ? (
            <EmptyState
              title="还没有装 Experience"
              body={"它们会在你需要的时候自己出现。\n先去 Market 挑一个。"}
              action="去 Market 看看"
              onAction={() => h.nav.root("market")}
            />
          ) : data ? (
            <>
              {mine.error && <OfflineBlock inline error={mine.error} onRetry={mine.reload} loading={mine.loading} />}
              {mine.cached && <GroupNote>已安装资料保留在手机上，运行状态待同步。</GroupNote>}
              <Groups hub={h} data={data} cached={mine.cached} on={on} note={note} onRealtime={tapRealtime} onGuardian={toggleGuardian} />
            </>
          ) : null}
        </View>
      </Page>
    </View>
  )
}

function Groups({
  hub: h,
  data,
  cached,
  on,
  note,
  onRealtime,
  onGuardian,
}: {
  hub: Hub
  data: MyExperiencesData
  cached: boolean
  on(row: ExperienceRow): boolean
  note: string
  onRealtime(row: ExperienceRow, list: ExperienceRow[]): void
  onGuardian(row: ExperienceRow, value: boolean): void
}) {
  const open = (row: ExperienceRow) => h.nav.push({name: "experience", slug: row.slug})
  const realtime = data.realtime
  const guardian = data.guardian
  return (
    <>
      {realtime.length > 0 && (
        <View>
          <SectionLabel title={cached ? `实时 · ${realtime.length}` : `实时 · 开着 ${realtime.filter(on).length} 个`} right="只能开一个" />
          {realtime.map((row, i) => (
            <Row key={row.slug} row={row} last={i === realtime.length - 1} onOpen={() => open(row)}>
              {cached ? <RowHint>待同步</RowHint> : <Radio testID={`radio-${row.slug}`} label={row.name} on={on(row)} onPress={() => onRealtime(row, realtime)} />}
            </Row>
          ))}
          {!cached && <GroupNote>{note}</GroupNote>}
        </View>
      )}
      {realtime.length > 0 && guardian.length > 0 && <Gap h={22} />}
      {guardian.length > 0 && (
        <View>
          <SectionLabel title={`守候 · ${guardian.length}`} right="可以同时开" />
          {guardian.map((row, i) => (
            <Row key={row.slug} row={row} last={i === guardian.length - 1} onOpen={() => open(row)}>
              {cached ? <RowHint>待同步</RowHint> : <HubSwitch
                testID={`switch-${row.slug}`}
                label={row.name}
                value={on(row)}
                onChange={(value) => onGuardian(row, value)}
              />}
            </Row>
          ))}
          <GroupNote>点名字进去看它做过什么、改触发条件。</GroupNote>
        </View>
      )}
    </>
  )
}

function Row({row, last, onOpen, children}: React.PropsWithChildren<{row: ExperienceRow; last: boolean; onOpen(): void}>) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 8,
        paddingHorizontal: 4,
        minHeight: hub.space.rowMin,
        borderBottomWidth: last ? 0 : hub.size.hairline,
        borderBottomColor: c.line,
      }}>
      <Pressable
        testID={`exp-${row.slug}`}
        accessibilityRole="button"
        accessibilityLabel={row.name}
        onPress={onOpen}
        style={{flex: 1, minWidth: 0, alignSelf: "stretch", justifyContent: "center"}}>
        <Text style={[hubType.row, {color: c.ink}]} numberOfLines={1}>
          {row.name}
        </Text>
      </Pressable>
      {children}
    </View>
  )
}

const GroupNote = ({children}: React.PropsWithChildren) => (
  <Text style={{paddingTop: 9, paddingHorizontal: 4, fontSize: 12, lineHeight: 18.6, color: c.weak}}>{children}</Text>
)
