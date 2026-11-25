import React from "react"
import {Text, View} from "react-native"
import {Gap, NavBack, Page, SectionLabel} from "../../components/primitives"
import {useQuery} from "../../data/store"
import {hub, hubType} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {AppRow, MarketRow, useInstaller} from "./Market"

const c = hub.color

/** 开发者 bio: the first line is the tagline under the name, the rest is the intro. */
export function splitBio(bio?: string) {
  const [tagline = "", ...rest] = (bio ?? "").split("\n")
  return {tagline: tagline.trim(), intro: rest.join("\n").trim()}
}

/** 开发者主页：字母头像、名字、一句话、介绍，他做的 Experience，还有他做的 App。 */
export function Developer({route}: {route: HubRoute}) {
  const developerId = route.name === "developer" ? route.developerId : ""
  const from = route.name === "developer" ? route.from : undefined
  const h = useHub()
  const installer = useInstaller(h)
  const page = useQuery(`developer:${developerId}`, (s) => s.api.developer(developerId))
  const apps = useQuery("apps", (s) => s.extras.apps())
  const data = page.data
  const theirApps = (apps.data ?? []).filter((a) => a.developerId === developerId)
  const {tagline, intro} = splitBio(data?.bio)
  const name = data?.developer.name ?? ""

  return (
    <Page testID="developer-page" gutter={false}>
      <NavBack label={from ?? "返回"} onPress={h.nav.back} />
      <Gap h={6} />
      {data && (
        <View style={{paddingHorizontal: hub.space.page}}>
          <View style={{flexDirection: "row", alignItems: "center", gap: 14}}>
            <View
              style={{
                width: 64,
                height: 64,
                borderRadius: 16,
                backgroundColor: c.devBg,
                alignItems: "center",
                justifyContent: "center",
              }}>
              <Text style={{fontSize: 24, fontWeight: "600", color: c.devInk}}>{name.slice(0, 1).toUpperCase()}</Text>
            </View>
            <View style={{flex: 1, minWidth: 0}}>
              <Text accessibilityRole="header" style={[hubType.expTitle, {color: c.ink}]}>
                {name}
              </Text>
              {!!tagline && <Text style={{marginTop: 3, fontSize: 13, lineHeight: 18, color: c.weak}}>{tagline}</Text>}
            </View>
          </View>
          {!!intro && (
            <>
              <Gap h={16} />
              <Text style={[hubType.body, {color: c.ink}]}>{intro}</Text>
            </>
          )}
          <Gap h={24} />
          <SectionLabel title="Experience" right={data.experiences.length} />
          {data.experiences.map((card, i) => (
            <MarketRow
              key={card.slug}
              card={card}
              installer={installer}
              last={i === data.experiences.length - 1}
              onPress={() => h.nav.push({name: "market-experience", slug: card.slug})}
            />
          ))}
          {theirApps.length > 0 && (
            <>
              <Gap h={22} />
              <SectionLabel title="App" right={theirApps.length} />
              {theirApps.map((app, i) => (
                <AppRow key={app.id} app={app} last={i === theirApps.length - 1} onOpen={() => h.nav.push({name: "app", appId: app.id})} />
              ))}
            </>
          )}
        </View>
      )}
    </Page>
  )
}
