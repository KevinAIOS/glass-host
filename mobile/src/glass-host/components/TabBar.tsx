import React from "react"
import {Pressable, Text, View} from "react-native"
import Svg, {Circle, Path, Rect} from "react-native-svg"
import {useSafeAreaInsets} from "react-native-safe-area-context"
import {archivo, hub, hubType} from "../theme"
import {hubTabs, type HubTab} from "../screens/routes"

const c = hub.color
function TabIcon({tab, color}: {tab: HubTab; color: string}) {
  const p = {stroke: color, strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, fill: "none"}
  return (
    <Svg width={21} height={21} viewBox="0 0 24 24" accessibilityElementsHidden>
      {tab === "experiences" && (
        <>
          <Circle cx={12} cy={12} r={3.2} {...p} />
          <Path
            d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"
            {...p}
          />
        </>
      )}
      {tab === "apps" &&
        [
          [3.5, 3.5],
          [13.5, 3.5],
          [3.5, 13.5],
          [13.5, 13.5],
        ].map(([x, y]) => <Rect key={`${x}${y}`} x={x} y={y} width={7} height={7} rx={2} {...p} />)}
      {tab === "assets" && (
        <>
          <Rect x={3} y={5} width={18} height={14} rx={2.5} {...p} />
          <Path d="M3 16l5-4 4 3 3-2.5 6 4.5" {...p} />
          <Circle cx={8.5} cy={9.5} r={1.4} {...p} />
        </>
      )}
      {tab === "market" && (
        <>
          <Path d="M4 8h16l-1.3 11.2a1.8 1.8 0 01-1.8 1.6H7.1a1.8 1.8 0 01-1.8-1.6z" {...p} />
          <Path d="M8.6 8V6.2a3.4 3.4 0 016.8 0V8" {...p} />
        </>
      )}
    </Svg>
  )
}

/** 底部 tab 栏：高 82，四个 tab；tab 之间直接换，不做动画。 */
export function TabBar({active, onSelect}: {active: HubTab; onSelect(tab: HubTab): void}) {
  const insets = useSafeAreaInsets()
  return (
    <View
      accessibilityRole="tablist"
      style={{
        height: Math.max(hub.size.tabBar, 48 + insets.bottom),
        flexDirection: "row",
        alignItems: "flex-start",
        paddingTop: 11,
        paddingHorizontal: 6,
        backgroundColor: c.tabBar,
        borderTopWidth: hub.size.hairline,
        borderTopColor: c.line,
      }}>
      {hubTabs.map(({id, label}) => {
        const on = id === active
        const color = on ? c.ink : c.tabOff
        return (
          <Pressable
            key={id}
            testID={`tab-${id}`}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{selected: on}}
            onPress={() => onSelect(id)}
            style={{flex: 1, alignItems: "center", gap: 5, paddingVertical: 6}}>
            <TabIcon tab={id} color={color} />
            <Text style={[hubType.tab, archivo(on ? 500 : 400), {color}]}>{label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}
