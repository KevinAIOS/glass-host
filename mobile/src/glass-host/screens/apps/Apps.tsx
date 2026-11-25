import {requestError} from "../../data/request-error"
import React, {useEffect, useRef, useState} from "react"
import {Keyboard, Text, View} from "react-native"
import {BigTitle, EmptyState, FadeIn, ListRow, Page, Pill, Press, ProductIcon, SearchBox, SectionLabel, glyphFor} from "../../components/primitives"
import {AccountAvatar} from "../AccountAvatar"
import {canUninstall} from "../../data/local-apps"
import type {SeedApp} from "../../data/seed"
import {invalidate, useQuery} from "../../data/store"
import {hub, hubType} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
export type AppItem = SeedApp
const categoryOrder = ["办公", "生活", "社交", "学习", "系统"]

/**
 * The Apps tab layout: 最近用过 (installed, used lately), then the installed
 * rest by category (办公 · 3 …), then 新来的 (not installed, new). Recent apps
 * are not repeated in their category. When only 系统 is left, 新来的 hides too
 * (APEmpty).
 */
export function groupApps(apps: AppItem[]) {
  const installed = apps.filter((a) => a.installed)
  const recent = installed.filter((a) => a.recent).slice(0, 4)
  const rest = installed.filter((a) => !recent.includes(a))
  const cats = [...categoryOrder, ...new Set(rest.map((a) => a.category).filter((x) => !categoryOrder.includes(x)))]
  const sections = cats
    .map((category) => ({category, apps: rest.filter((a) => a.category === category)}))
    .filter((s) => s.apps.length)
  const empty = !installed.some((a) => a.category !== "系统")
  const fresh = empty ? [] : apps.filter((a) => !a.installed && a.isNew)
  return {recent, sections, fresh, empty}
}

/** Words an app answers to besides its name and summary (the search is local until phase 3). */
const hints: Record<string, string> = {
  "nearby-food": "吃饭 餐厅",
  takeout: "吃饭 餐",
  booking: "吃饭 餐厅",
  taxi: "车 出门",
  maps: "路 导航",
}
/** 想干什么: 你装了的 / 还没用过的. */
export function searchApps(apps: AppItem[], query: string) {
  const q = query.trim()
  if (!q) return {mine: [], other: []}
  const hit = (a: AppItem) => [a.name, a.summary, hints[a.id] ?? ""].some((t) => t.includes(q))
  const found = apps.filter(hit)
  return {mine: found.filter((a) => a.installed), other: found.filter((a) => !a.installed)}
}

/** APApps / APEmpty / APSearch / APMenu / APDelete / AAppsDeleted. */
export function Apps({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const q = useQuery("apps", (s) => s.extras.apps())
  const [query, setQuery] = useState("")
  const [searching, setSearching] = useState(false)
  const active = h.nav.state.tab === "apps"
  const wasActive = useRef(active)
  useEffect(() => {
    if (wasActive.current && !active) {
      Keyboard.dismiss()
      setQuery("")
      setSearching(false)
    }
    wasActive.current = active
  }, [active])
  const apps = q.data ?? []
  const open = (a: AppItem) => h.nav.push({name: "app-full", appId: a.id})
  const results = searchApps(apps, query)
  const showResults = searching && query.trim().length > 0
  return (
    <View style={{flex: 1}}>
      <BigTitle title="Apps" right={<AccountAvatar onPress={h.nav.openAccount} />} />
      <View style={{paddingHorizontal: hub.space.page, paddingBottom: 20}}>
        <SearchBox
          testID="apps-search"
          placeholder="想干什么"
          value={query}
          onChangeText={setQuery}
          onFocus={() => setSearching(true)}
          onCancel={
            searching
              ? () => {
                  setQuery("")
                  setSearching(false)
                }
              : undefined
          }
        />
      </View>
      <Page keyboardDismissMode="on-drag">
        {showResults ? (
          <FadeIn deps={[query]}>
            {results.mine.length + results.other.length === 0 ? (
              <EmptyState title={`没找到「${query.trim()}」`} body="换个说法试试，说说你想干什么。" />
            ) : (
              <>
                {results.mine.length > 0 && (
                  <>
                    <SectionLabel title="你装了的" right={results.mine.length} />
                    {results.mine.map((a, i) => (
                      <ListRow
                        key={a.id}
                        testID={`result-${a.id}`}
                        title={a.name}
                        meta={a.summary}
                        left={<AppIcon app={a} size={44} />}
                        pad={[10, 4]}
                        last={i === results.mine.length - 1}
                        onPress={() => open(a)}
                      />
                    ))}
                  </>
                )}
                {results.other.length > 0 && (
                  <View style={{marginTop: results.mine.length ? 24 : 0}}>
                    <SectionLabel title="还没用过的" right={results.other.length} />
                    {results.other.map((a, i) => (
                      <ListRow
                        key={a.id}
                        testID={`result-${a.id}`}
                        title={a.name}
                        meta={a.summary}
                        left={<AppIcon app={a} size={44} />}
                        pad={[10, 4]}
                        last={i === results.other.length - 1}
                        onPress={() => h.nav.push({name: "app", appId: a.id})}
                        right={<Pill label="打开" variant="fill" testID={`open-${a.id}`} onPress={() => open(a)} />}
                      />
                    ))}
                  </View>
                )}
              </>
            )}
          </FadeIn>
        ) : q.error && !q.data ? (
          <EmptyState title={requestError(q.error!).title} body={requestError(q.error!).body} action="重试" onAction={() => void q.reload()} />
        ) : (
          q.data && <AppsBody hub={h} apps={apps} onOpen={open} />
        )}
      </Page>
    </View>
  )
}

function AppsBody({hub: h, apps, onOpen}: {hub: Hub; apps: AppItem[]; onOpen(a: AppItem): void}) {
  const {recent, sections, fresh} = groupApps(apps)
  const onLong = (a: AppItem, anchor: {x: number; y: number; width: number; height: number}) =>
    void appMenu(h, a, anchor)
  return (
    <>
      {recent.length > 0 && (
        <View style={{marginBottom: 22}}>
          <SectionLabel title="最近用过" />
          <Grid apps={recent} onOpen={onOpen} onLong={onLong} />
        </View>
      )}
      {sections.map((s) => (
        <View key={s.category} style={{marginBottom: 22}}>
          <SectionLabel title={`${s.category} · ${s.apps.length}`} />
          <Grid apps={s.apps} onOpen={onOpen} onLong={onLong} />
        </View>
      ))}
      {fresh.length > 0 && (
        <View>
          <SectionLabel title="新来的" right="全部" />
          {fresh.map((a, i) => (
            <ListRow
              key={a.id}
              testID={`new-${a.id}`}
              title={a.name}
              meta={a.summary}
              left={<AppIcon app={a} size={44} />}
              pad={[10, 4]}
              last={i === fresh.length - 1}
              onPress={() => h.nav.push({name: "app", appId: a.id})}
            />
          ))}
        </View>
      )}
    </>
  )
}

type Anchor = {x: number; y: number; width: number; height: number}
function Grid({apps, onOpen, onLong}: {apps: AppItem[]; onOpen(a: AppItem): void; onLong(a: AppItem, anchor: Anchor): void}) {
  return (
    <View style={{flexDirection: "row", flexWrap: "wrap", rowGap: 16, columnGap: 12}}>
      {apps.map((a) => (
        <GridItem key={a.id} app={a} onOpen={() => onOpen(a)} onLong={(anchor) => onLong(a, anchor)} />
      ))}
    </View>
  )
}
function GridItem({app, onOpen, onLong}: {app: AppItem; onOpen(): void; onLong(anchor: Anchor): void}) {
  const ref = useRef<View>(null)
  return (
    <Press
      testID={`app-${app.id}`}
      accessibilityRole="button"
      accessibilityLabel={app.name}
      onPress={onOpen}
      delayLongPress={380}
      onLongPress={() => ref.current?.measureInWindow((x, y, width, height) => onLong({x, y, width, height}))}
      outerStyle={{width: "22%", flexGrow: 1, maxWidth: "23%"}}
      style={{alignItems: "center"}}>
      <View ref={ref} collapsable={false} style={{alignItems: "center"}}>
        <AppIcon app={app} size={62} />
        <Text numberOfLines={1} style={{marginTop: 8, fontSize: 11, lineHeight: 15, letterSpacing: -0.055, color: c.ink}}>
          {app.name}
        </Text>
      </View>
    </Press>
  )
}

/** The App's own icon from the catalog, or the coloured tile. */
export const AppIcon = ({app, size}: {app: Pick<AppItem, "name" | "iconUrl">; size: number}) => (
  <ProductIcon iconUrl={app.iconUrl} glyph={glyphFor("app", app.name)} size={size} />
)

/** What the long-press menu offers: 查看详情 always; 卸载 only for what the user installed themselves. */
export function appMenuActions(app: Pick<AppItem, "source">, fake: boolean) {
  const actions: {label: string; value: string; danger?: boolean}[] = [{label: "查看详情", value: "detail"}]
  if (canUninstall(app)) actions.push({label: "卸载", value: "delete", danger: true})
  else if (fake) actions.push({label: "删除", value: "delete", danger: true})
  return actions
}

/** Long press: 查看详情 / 卸载 → 卸载「某某」？ (bundled Apps cannot go; the design's 删除 stays in fake mode) */
async function appMenu(h: Hub, app: AppItem, anchor: Anchor) {
  const fake = h.source().config.kind === "fake"
  const v = await h.overlay.menu({
    anchor,
    previewStyle: "floating",
    width: 212,
    preview: (
      <View style={{alignItems: "center"}}>
        <AppIcon app={app} size={62} />
        <Text style={{marginTop: 8, fontSize: 11, lineHeight: 15, fontWeight: "600", color: c.ink}}>{app.name}</Text>
      </View>
    ),
    actions: appMenuActions(app, fake),
  })
  if (v === "detail") h.nav.push({name: "app", appId: app.id})
  if (v !== "delete") return
  const n = app.permissions?.length ?? 0
  const uninstall = canUninstall(app)
  const ok = await h.overlay.alert({
    title: uninstall ? `卸载「${app.name}」？` : `删掉「${app.name}」？`,
    message: uninstall ? "给它的授权会一起收回，它存在手机里的资料也会删掉。" : n ? `它拿到的 ${n} 项授权会一起收回。` : undefined,
    actions: [
      {label: "取消", role: "cancel", value: "cancel"},
      {label: uninstall ? "卸载" : "删掉", role: "danger", value: "delete"},
    ],
  })
  if (ok !== "delete") return
  try {
    await h.source().extras.deleteApp(app.id)
    invalidate()
  } catch (error) {
    const why = error instanceof Error && error.message ? error.message : "没有成功，再试一次"
    void h.overlay.alert({title: why, actions: [{label: "好", role: "strong"}]})
  }
}
// Keep the type import used by the grid label style in one place.
void hubType
