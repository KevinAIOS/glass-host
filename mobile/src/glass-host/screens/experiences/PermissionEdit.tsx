import {OfflineBlock} from "../../components/OfflineBlock"
import {requestError} from "../../data/request-error"
import React, {useRef, useState} from "react"
import {Text, View} from "react-native"
import {CardButton, CheckGlyph, EmptyState, Gap, ListRow, NavBack, Page, SectionLabel, Spinner} from "../../components/primitives"
import {clock, dayLabel} from "../../data/format"
import {useQuery} from "../../data/store"
import {captureDisplayContext, confirmDisplayPermission, useInstalledPermissions} from "../../data/installed-display"
import type {PermissionChange, PermissionRow} from "../../data/types"
import {hub, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {Gone, isGranted, SubHeader, useExperienceDetail} from "./Permissions"

const c = hub.color
type Grant = Exclude<PermissionChange["state"], "not_allowed">
const options: {state: Grant; title: string; meta: string}[] = [
  {state: "allowed", title: "允许", meta: "它需要的时候就能用"},
  {state: "while_running", title: "只在它工作时", meta: "每次它开始工作到停下"},
  {state: "this_time", title: "只在这次", meta: "这次工作结束或重新连接后收回"},
]

/** 权限单项：它什么时候能用 + 红色「收回」。 */
export function PermissionEdit({route}: {route: HubRoute}) {
  const {slug, permission} = route.name === "permission" ? route : {slug: "", permission: ""}
  const h = useHub()
  const detail = useExperienceDetail(slug)
  const perms = useInstalledPermissions(slug)
  const usage = useQuery(`permission-usage:${slug}`, (s) => s.api.permissionUsage(slug))
  const [chosen, setChosen] = useState<PermissionRow["state"]>()
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Grant>()
  const inFlight = useRef(false)
  const row = perms.data?.find((p) => p.permission === permission)
  if ((detail.error?.code === "not_found" || perms.error?.code === "not_found") && !perms.data)
    return <Gone label="它能用的" onBack={h.nav.back} />
  const state = chosen ?? row?.state

  const choose = async (next: Grant) => {
    if (inFlight.current || state === next) return
    inFlight.current = true
    setBusy(true)
    setPending(next)
    const context = captureDisplayContext()
    try {
      const ok = await h.act((confirmed) => h.source().api.setPermission(slug, permission, next, confirmed), "primary")
      if (ok) {
        confirmDisplayPermission(context, slug, permission, next)
        setChosen(next)
        await perms.reload()
      }
    } finally {
      setChosen(undefined)
      setPending(undefined)
      inFlight.current = false
      setBusy(false)
    }
  }
  const revoke = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const context = captureDisplayContext()
    try {
      const ok = await h.act((confirmed) => h.source().api.setPermission(slug, permission, "not_allowed", confirmed), "danger")
      if (ok) {
        confirmDisplayPermission(context, slug, permission, "not_allowed")
        h.nav.back()
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const last = usage.data?.filter((u) => u.permission === permission).sort((a, b) => b.at - a.at)[0]
  const meta = [detail.data?.name, row?.purpose].filter(Boolean).join(" · ")
  return (
    <View style={{flex: 1}}>
      <NavBack label="它能用的" onPress={h.nav.back} />
      <SubHeader title={row?.name ?? ""} meta={meta} />
      <Gap h={18} />
      <Page testID="permission-edit">
        {perms.error && !perms.data ? (
          <EmptyState title={requestError(perms.error!).title} body={requestError(perms.error!).body} action="重试" onAction={() => void perms.reload()} />
        ) : row ? (
          <>
            {perms.error && <OfflineBlock inline error={perms.error} onRetry={perms.reload} loading={perms.loading} />}
              {perms.cached && <Text style={{fontSize: 12, color: c.weak, marginBottom: 12}}>上次确认的权限；「只在这次」不代表现在仍有效。联网同步后可以修改。</Text>}
            <SectionLabel title="它什么时候能用" />
            {options.map((o, i) => (
              <ListRow
                key={o.state}
                testID={`perm-opt-${o.state}`}
                title={o.title}
                meta={o.meta}
                pad={[12, 2]}
                last={i === options.length - 1}
                accessibilityLabel={`${o.title}${state === o.state ? "，已选" : ""}`}
                onPress={busy || perms.cached ? undefined : () => void choose(o.state)}
                right={pending === o.state ? <Spinner color={c.accent} /> : state === o.state ? <CheckGlyph color={c.accent} size={18} /> : null}
              />
            ))}
            {!perms.cached && isGranted({state: state ?? row.state}) && (
              <>
                <Gap h={26} />
                <CardButton label="收回" danger testID="revoke" busy={busy} onPress={() => void revoke()} />
              </>
            )}
            {!perms.cached && last && (
              <>
                <Gap h={20} />
                <Text style={[{fontSize: 12, lineHeight: 21, color: c.weak, paddingHorizontal: 2}, numeric]}>
                  最近一次用是{dayLabel(last.at)} {clock(last.at)}。
                </Text>
              </>
            )}
          </>
        ) : null}
      </Page>
    </View>
  )
}
