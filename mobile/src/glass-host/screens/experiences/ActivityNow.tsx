/**
 * The 「现在」 line of a running Experience's card and the tool timeline on its run page.
 * Both read the Runtime Workbench's tool steps (activity-tools): runtime words only.
 */
import React, {useEffect, useMemo, useState, useSyncExternalStore} from "react"
import {Text, View, type StyleProp, type TextStyle} from "react-native"
import {SectionLabel, num} from "../../components/primitives"
import {clock} from "../../data/format"
import {useHubSource} from "../../data/source"
import {hub, numeric} from "../../theme"
import {nowLine, phaseLabel, toolLabel, type ToolStep} from "../../activity-tools"
import {packagedActivity, type PackagedActivityView} from "../../assistant-experience"
import type {RuntimeWorkbenchController, WorkbenchState} from "../../runtime-workbench"

const c = hub.color

/** The workbench controller, loaded lazily (it owns native storage and the glasses bridge), absent in fake mode. */
export function workbench(): RuntimeWorkbenchController | null {
  try {
    return (require("../../runtime-host") as typeof import("../../runtime-host")).runtimeWorkbench
  } catch {
    return null
  }
}
const none = () => () => {}
const nothing = () => null

/** The workbench state (null in fake mode). */
export function useWorkbenchState(): WorkbenchState | null {
  const source = useHubSource()
  const controller = useMemo(() => (source.fake ? null : workbench()), [source])
  return useSyncExternalStore(controller?.subscribe ?? none, controller?.getSnapshot ?? nothing)
}

/** A packaged Experience's live Activity on this phone, when its session stream is here. */
export function usePackagedActivity(slug: string): PackagedActivityView | null {
  const state = useWorkbenchState()
  return useMemo(() => (state ? packagedActivity(state, slug) : null), [state, slug])
}

/**
 * 「现在」: the latest tool in runtime words, else `fallback` (e.g. the Hub's status_line).
 * A tool shows only once it has run BRIEF_MS, so quick ones never flicker.
 */
export function NowText({steps, fallback, style, testID}: {steps: ToolStep[]; fallback: string; style?: StyleProp<TextStyle>; testID?: string}) {
  const [now, setNow] = useState(Date.now)
  const line = nowLine(steps, now)
  useEffect(() => {
    if (line.recheckAt === null) return
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, line.recheckAt - Date.now()) + 20)
    return () => clearTimeout(t)
  }, [line.recheckAt])
  useEffect(() => setNow(Date.now()), [steps])
  return (
    <Text testID={testID} numberOfLines={1} style={style}>
      {`现在：${line.text ?? fallback}`}
    </Text>
  )
}

/** 它做过的: every tool step of this Activity, in order, with its state and time. */
export function ToolTimeline({steps}: {steps: ToolStep[]}) {
  if (!steps.length) return null
  return (
    <View testID="tool-timeline">
      <SectionLabel title="它做过的" right={steps.length} />
      {steps.map((step) => (
        <View key={step.key} style={{flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 2, paddingVertical: 7}}>
          <Text style={[{fontSize: 13, color: c.weak}, numeric]}>{num(clock(step.startedAt))}</Text>
          <Text style={{flex: 1, fontSize: 14, lineHeight: 21, color: c.ink}}>{toolLabel(step)}</Text>
          <Text style={{fontSize: 13, color: step.phase === "failed" ? c.weak : c.sec}}>{phaseLabel[step.phase]}</Text>
        </View>
      ))}
    </View>
  )
}
