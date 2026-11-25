import React from "react"
import {View} from "react-native"
import {Avatar, BigTitle} from "../components/primitives"
import {hub} from "../theme"

const block = (height: number, width: number | `${number}%` = "100%", radius = 8) => (
  <View style={{height, width, borderRadius: radius, backgroundColor: hub.color.fill2, marginBottom: 12}} />
)
/** 开屏 · 骨架不是 logo：首页的骨架，数据一到就换成真的。 */
export function Splash() {
  return (
    <View testID="splash" style={{flex: 1, paddingTop: 54}}>
      <BigTitle title="Experiences" right={<Avatar />} />
      <View style={{paddingHorizontal: hub.space.page}}>
        {block(170, "100%", hub.radius.card)}
        <View style={{height: 8}} />
        {block(10, "22%")}
        {block(16, "70%")}
        {block(16, "58%")}
        {block(16, "64%")}
        <View style={{height: 8}} />
        {block(96, "100%", hub.radius.card)}
      </View>
    </View>
  )
}
