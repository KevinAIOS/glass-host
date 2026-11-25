import {requestError} from "../../data/request-error"
import React, {useState} from "react"
import {Pressable, Text, View} from "react-native"
import {EmptyState, FadeIn, IconTile, ListRow, NavBack, Page, SectionLabel, glyphFor} from "../../components/primitives"
import {useQuery} from "../../data/store"
import {captureDisplayContext, confirmDisplayPermission, useInstalledPrivacySummary} from "../../data/installed-display"
import type {PrivacySummary} from "../../data/types"
import {PERMISSION_LABELS} from "../../app-permission-prompt"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
/** 隐私 groups are named by capability; revoking an Experience's use goes through its permission id. */
export const permissionOfCapability: Record<string, string> = {
  麦克风: "aios.permission.microphone",
  位置: "aios.permission.location",
  摄像头: "aios.permission.camera",
}
const key = (capability: string, slug: string) => `${capability}:${slug}`
const STATE: Record<string, string> = {
  allowed: "允许", while_running: "仅在它工作时", this_time: "只这一次", not_allowed: "不允许",
}
/** 「麦克风 · 允许，摄像头 · 仅在它工作时」 / 「什么都没给」 */
export function grantLine(permissions: PrivacySummary["items"][number]["permissions"]) {
  const given = permissions.filter((p) => p.state !== "not_allowed" && p.state !== "never_requested")
  if (!given.length) return "什么都没给"
  return given.map((p) => `${p.name} · ${STATE[p.state] ?? p.state}`).join("，")
}
/** The Apps installed on this phone and what each one was granted, from the Host's own store. */
function localAppGrants(): PrivacySummary["items"] {
  try {
    const {listLocalApps} = require("../../data/local-apps") as typeof import("../../data/local-apps")
    const {appPermissions} = require("../../app-permissions-native") as typeof import("../../app-permissions-native")
    return listLocalApps().map((app) => ({
      slug: app.packageName,
      name: app.name,
      kind: "app" as const,
      permissions: appPermissions.recorded(app.packageName).map((p) => ({
        permission: p, name: PERMISSION_LABELS[p as keyof typeof PERMISSION_LABELS] ?? p, state: "allowed",
      })),
    }))
  } catch {
    return []
  }
}

/** SETPrivacy / P2PrivacyEmpty · 隐私: who uses the microphone, location and camera. */
export function Privacy({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const q = useQuery("privacy", (s) => s.extras.privacy())
  const summary = useInstalledPrivacySummary()
  const [revoked, setRevoked] = useState<Set<string>>(new Set())
  const groups = (q.error ? [] : q.data ?? [])
    .map((g) => ({...g, users: g.users.filter((u) => !revoked.has(key(g.capability, u.slug)))}))
    .filter((g) => g.users.length)
  const drop = (capability: string, slug: string) => setRevoked((s) => new Set(s).add(key(capability, slug)))
  const revoke = async (capability: string, user: {slug: string; name: string; kind: string}) => {
    if (user.kind === "Experience") {
      const permission = permissionOfCapability[capability]
      if (!permission) return
      const context = captureDisplayContext()
      const ok = await h.act((confirmed) => h.source().api.setPermission(user.slug, permission, "not_allowed", confirmed), "danger")
      if (ok) {
        confirmDisplayPermission(context, user.slug, permission, "not_allowed")
        drop(capability, user.slug)
      }
      return
    }
    // Apps: not in the phone contract yet, kept on the phone.
    const v = await h.overlay.alert({
      title: `收回${capability}？`,
      message: `「${user.name}」下次要用${capability}的时候会再问你。`,
      actions: [
        {label: "取消", role: "cancel", value: "cancel"},
        {label: "收回", role: "danger", value: "revoke"},
      ],
    })
    if (v === "revoke") drop(capability, user.slug)
  }
  return (
    <View style={{flex: 1}}>
      <NavBack label="账号" onPress={h.nav.back} />
      <Page>
        <Text accessibilityRole="header" style={[hubType.pageTitle, {paddingTop: 8, paddingBottom: 22, color: c.ink}]}>
          隐私
        </Text>
        {q.data && !q.error && !groups.length ? (
          <FadeIn>
            <EmptyState
              title="还没有谁在用你的麦克风、位置和摄像头"
              body={"有 Experience 或 App 想用的时候会先问你，\n你给了，才会列在这里。"}
            />
          </FadeIn>
        ) : q.error ? (
          <EmptyState title={requestError(q.error!).title} body={requestError(q.error!).body} action="重试" onAction={() => void q.reload()} />
        ) : (
          groups.map((g, gi) => (
            <View key={g.capability} style={{marginTop: gi ? 26 : 0}}>
              <View style={{flexDirection: "row", alignItems: "baseline", gap: 8, paddingHorizontal: 2, paddingBottom: 8}}>
                <Text accessibilityRole="header" style={[hubType.section, {flex: 1, color: c.weak}]}>
                  {g.capability} · {g.users.length} 个在用
                </Text>
                <Text style={[{fontSize: 11, color: c.weak}, numeric]}>最近一次 {g.lastUsed}</Text>
              </View>
              {g.users.map((u, i) => (
                <ListRow
                  key={u.slug}
                  title={u.name}
                  meta={`${u.kind} · ${u.usage}`}
                  pad={[11, 2]}
                  last={i === g.users.length - 1}
                  left={<IconTile glyph={glyphFor(u.kind === "App" ? "app" : "experience", u.name, u.slug)} size={34} />}
                  right={
                    <Pressable
                      testID={`revoke-${permissionOfCapability[g.capability]?.split(".").pop() ?? g.capability}-${u.slug}`}
                      accessibilityRole="button"
                      accessibilityLabel={`收回${u.name}的${g.capability}`}
                      hitSlop={10}
                      onPress={() => void revoke(g.capability, u)}>
                      <Text style={{fontSize: 14, color: c.red}}>收回</Text>
                    </Pressable>
                  }
                />
              ))}
            </View>
          ))
        )}
        {summary.cached && <Text style={[hubType.meta, {color: c.weak, marginTop: 16}]}>上次同步的权限记录，当前使用情况待同步。</Text>}
        <PerProduct items={summary.data?.items} />
      </Page>
    </View>
  )
}

/** 按 App / Experience 看: every installed one and what it was given (ask once → it stays until uninstall). */
function PerProduct({items}: {items?: PrivacySummary["items"]}) {
  const rows = [...(items ?? []), ...localAppGrants()]
  if (!rows.length) return null
  return (
    <View style={{marginTop: 30}} testID="privacy-per-product">
      <SectionLabel title="按 App / Experience 看" right={rows.length} />
      {rows.map((row, i) => (
        <ListRow
          key={`${row.kind}:${row.slug}`}
          testID={`grants-${row.slug}`}
          title={row.name}
          meta={`${row.kind === "app" ? "App" : "Experience"} · ${grantLine(row.permissions)}`}
          pad={[11, 2]}
          right={null}
          last={i === rows.length - 1}
          left={<IconTile glyph={glyphFor(row.kind === "app" ? "app" : "experience", row.name, row.slug)} size={34} />}
        />
      ))}
    </View>
  )
}
