import React from "react"
import {Text, View} from "react-native"
import {NavBack} from "../components/primitives"
import {hub} from "../theme"
import {useNav} from "./context"
import type {HubRoute} from "./routes"

/** Placeholder while a page is being built. */
export function Stub({title, route}: {title: string; route: HubRoute}) {
  const nav = useNav()
  return (
    <View style={{flex: 1}}>
      <NavBack label="返回" onPress={nav.back} />
      <Text style={{padding: hub.space.page, color: hub.color.weak}}>
        {title} · {JSON.stringify(route)}
      </Text>
    </View>
  )
}
