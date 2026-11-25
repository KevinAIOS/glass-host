import React from "react"
import {Pressable, Text, View} from "react-native"
import {useNav} from "../context"
import {ConversationPanel} from "./ConversationPanel"

/** The existing developer conversation entry, with chat and guardian timing in one surface. */
export function RealtimeWorkbench() {
  const nav = useNav()
  return <View style={{flex: 1, backgroundColor: "#fafbf8"}}>
    <View style={{flexDirection: "row", alignItems: "center", paddingHorizontal: 20, minHeight: 54}}>
      <Pressable accessibilityRole="button" accessibilityLabel="返回开发者" onPress={nav.back}
        style={{minHeight: 44, minWidth: 44, justifyContent: "center"}}>
        <Text style={{fontSize: 29, color: "#202922"}}>‹</Text>
      </Pressable>
      <Text accessibilityRole="header" style={{flex: 1, textAlign: "center", fontSize: 21, fontWeight: "600", color: "#202922"}}>会话</Text>
      <View style={{width: 44}} />
    </View>
    <ConversationPanel />
  </View>
}
