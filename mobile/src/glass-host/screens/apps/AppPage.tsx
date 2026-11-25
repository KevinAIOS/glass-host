import React from "react"
import {Text, View} from "react-native"
import {Card, DevTag, EmptyState, Gap, ListRow, NavBack, Note, Page, Pill, SectionLabel} from "../../components/primitives"
import {AppIcon} from "./Apps"
import {useQuery} from "../../data/store"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
const developerNames: Record<string, string> = {
  dev_aios: "AIOS",
  dev_lumenlabs: "LumenLabs",
  dev_wenzhou_lab: "Wenzhou Lab",
  dev_openroad: "OpenRoad",
}

/** APPage · App 详情页：打开、留存、开发者、类型、它要用你什么。 */
export function AppPage({route}: {route: HubRoute}) {
  const appId = route.name === "app" ? route.appId : ""
  const h = useHub()
  const q = useQuery("apps", (s) => s.extras.apps())
  const app = q.data?.find((a) => a.id === appId)
  const developer = app?.developerId
  return (
    <View style={{flex: 1}}>
      <NavBack label="Apps" onPress={h.nav.back} />
      <Page>
        {!app ? (
          q.loading ? null : (
            <EmptyState title="这个 App 已经不在了" action="返回" onAction={h.nav.back} />
          )
        ) : (
          <>
            <View style={{flexDirection: "row", alignItems: "center", gap: 14}}>
              <AppIcon app={app} size={66} />
              <View style={{flex: 1, minWidth: 0}}>
                <Text style={{fontSize: 20, fontWeight: "600", letterSpacing: -0.44, color: c.ink}}>{app.name}</Text>
                <Text style={[hubType.note, {marginTop: 3, color: c.weak}]}>{app.summary}</Text>
              </View>
              <Pill label="打开" size="md" testID="open-app" onPress={() => h.nav.replace({name: "app-full", appId: app.id})} />
            </View>
            <Gap h={22} />
            <Card radius={hub.radius.tile} style={{flexDirection: "row", paddingVertical: 14, paddingHorizontal: 8}}>
              <Stat label="回头还会再用" value={app.keepRate ? `${app.keepRate}%` : "—"} numeric />
              <Stat
                label="开发者"
                value={developer ? "" : "—"}
                extra={
                  developer ? (
                    <DevTag
                      plain
                      name={developerNames[developer] ?? developer}
                      onPress={() => h.nav.push({name: "developer", developerId: developer, from: app.name})}
                    />
                  ) : undefined
                }
              />
              <Stat label="类型" value={app.category} />
            </Card>
            <Gap h={22} />
            {!!app.description && <Text style={[hubType.body, {color: c.ink}]}>{app.description}</Text>}
            {!!app.permissions?.length && (
              <>
                <Gap h={26} />
                <SectionLabel title="它要用你什么" />
                {app.permissions.map(([name, why], i) => (
                  <ListRow key={name} title={name} meta={why} right={null} last={i === (app.permissions?.length ?? 0) - 1} pad={[10, 4]} />
                ))}
                <Note style={{paddingTop: 10, paddingHorizontal: 4}}>打开 App 后，点右上角「权限」管理授权。</Note>
              </>
            )}
          </>
        )}
      </Page>
    </View>
  )
}

function Stat({label, value, extra, numeric: isNumeric}: {label: string; value: string; extra?: React.ReactNode; numeric?: boolean}) {
  return (
    <View style={{flex: 1, alignItems: "center"}}>
      <Text style={[hubType.section, {color: c.weak}]}>{label}</Text>
      <View style={{marginTop: 5}}>{extra ?? <Text style={[{fontSize: 13, color: c.ink}, isNumeric ? numeric : null]}>{value}</Text>}</View>
    </View>
  )
}
