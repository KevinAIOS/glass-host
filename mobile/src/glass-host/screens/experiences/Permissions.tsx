import {OfflineBlock} from "../../components/OfflineBlock"
import {requestError} from "../../data/request-error"
import React from "react"
import {Text, View} from "react-native"
import {Chevron, EmptyState, Gap, ListRow, NavBack, Page, SectionLabel} from "../../components/primitives"
import {clock, dayLabel} from "../../data/format"
import {useQuery} from "../../data/store"
import {useInstalledDetail, useInstalledPermissions} from "../../data/installed-display"
import type {ExperienceDetail, PermissionRow, PermissionUsage} from "../../data/types"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color

// ------------------------------------------------------------------ shared by the Experience pages
export const permissionStatus: Record<PermissionRow["state"], string> = {
  allowed: "允许",
  while_running: "仅在它工作时",
  this_time: "只这一次",
  not_allowed: "未允许",
  never_requested: "没请求过",
}
export const isGranted = (p: Pick<PermissionRow, "state">) =>
  p.state === "allowed" || p.state === "while_running" || p.state === "this_time"
/** 眼镜摄像头 → 摄像头 (the short name used in sentences). */
export const shortPermissionName = (name: string) => name.replace(/^眼镜/, "")
/** 今天 14:22 / 昨天 14:22 / 9 月 17 日 14:22 */
export const whenText = (at: number, now = Date.now()) => `${dayLabel(at, now)} ${clock(at)}`
/** The most recent use of any permission, e.g. 最近一次用麦克风是 14:22。 */
export function lastUseNote(usage: PermissionUsage[] | undefined, rows: PermissionRow[], now = Date.now()) {
  const last = [...(usage ?? [])].sort((a, b) => b.at - a.at)[0]
  if (!last) return ""
  const name = rows.find((p) => p.permission === last.permission)?.name
  const when = dayLabel(last.at, now) === "今天" ? clock(last.at) : whenText(last.at, now)
  return `最近一次用${name ? shortPermissionName(name) : ""}是 ${when}。`
}
export const detailKey = (slug: string) => `experience:${slug}`
export const useExperienceDetail = useInstalledDetail

/** Title block of the permission pages: 30pt title + one meta line. */
export function SubHeader({title, meta}: {title: string; meta?: string}) {
  return (
    <View style={{paddingTop: 8, paddingHorizontal: hub.space.page, paddingBottom: 6}}>
      <Text accessibilityRole="header" style={[hubType.subTitle, {color: c.ink, lineHeight: 32}]}>
        {title}
      </Text>
      {!!meta && <Text style={[hubType.meta, numeric, {color: c.weak, marginTop: 6}]}>{meta}</Text>}
    </View>
  )
}
export function Gone({label, onBack}: {label: string; onBack(): void}) {
  return (
    <View style={{flex: 1}}>
      <NavBack label={label} onPress={onBack} />
      <EmptyState title="它已经卸载了" body="已经记下的产出还留在 Assets 里。" action="回去" onAction={onBack} />
    </View>
  )
}

// ------------------------------------------------------------------ 它能用的
/** 它能用的：正在用 / 没给它 两组，每一条写着它要来干什么。 */
export function Permissions({route}: {route: HubRoute}) {
  const slug = route.name === "permissions" ? route.slug : ""
  const h = useHub()
  const detail = useExperienceDetail(slug)
  const perms = useInstalledPermissions(slug)
  const usage = useQuery(`permission-usage:${slug}`, (s) => s.api.permissionUsage(slug))
  const name = detail.data?.name ?? ""
  if ((detail.error?.code === "not_found" || perms.error?.code === "not_found") && !perms.data)
    return <Gone label={name || "返回"} onBack={h.nav.back} />
  const rows = perms.data ?? []
  const using = rows.filter(isGranted)
  const nope = rows.filter((p) => !isGranted(p))
  const open = (p: PermissionRow) => h.nav.push({name: "permission", slug, permission: p.permission})
  const group = (list: PermissionRow[]) =>
    list.map((p, i) => (
      <ListRow
        key={p.permission}
        testID={`perm-${p.permission}`}
        title={p.name}
        meta={p.purpose}
        pad={[11, 2]}
        last={i === list.length - 1}
        onPress={() => open(p)}
        right={
          <View style={{flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0}}>
            <Text style={[hubType.meta, {color: c.weak}]}>{permissionStatus[p.state]}</Text>
            <Chevron />
          </View>
        }
      />
    ))
  const note = lastUseNote(usage.data, rows)
  return (
    <View style={{flex: 1}}>
      <NavBack label={name || "返回"} onPress={h.nav.back} />
      <SubHeader title="它能用的" meta={name ? `${name} · ${using.length} 项已允许` : undefined} />
      <Gap h={12} />
      <Page testID="permissions">
        {perms.error && !perms.data ? (
          <EmptyState title={requestError(perms.error!).title} body={requestError(perms.error!).body} action="重试" onAction={() => void perms.reload()} />
        ) : perms.data ? (
          <>
            {perms.error && <OfflineBlock inline error={perms.error} onRetry={perms.reload} loading={perms.loading} />}
              {perms.cached && <Text style={[hubType.meta, {color: c.weak, marginBottom: 12}]}>上次同步的权限，当前使用情况待同步。</Text>}
            {using.length > 0 && (
              <>
                <SectionLabel title={perms.cached ? "已确认的权限" : "正在用"} />
                {group(using)}
              </>
            )}
            {using.length > 0 && nope.length > 0 && <Gap h={24} />}
            {nope.length > 0 && (
              <>
                <SectionLabel title="没给它" />
                {group(nope)}
              </>
            )}
            <Gap h={22} />
            <Text style={[{fontSize: 12, lineHeight: 21, color: c.weak, paddingHorizontal: 2}, numeric]}>
              {perms.cached ? "这里保留的是上次确认记录；「只这一次」不代表现在仍有效。联网同步后可以修改。" : `每一条都写着它要来干什么。点进去可以改成「允许」「只在它工作时」「只在这次」或者「收回」。${note}`}
            </Text>
          </>
        ) : null}
      </Page>
    </View>
  )
}
