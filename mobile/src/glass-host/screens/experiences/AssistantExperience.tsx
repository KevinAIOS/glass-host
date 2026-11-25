import React, {useEffect, useMemo, useState, useSyncExternalStore} from "react"
import {Image, Text, View} from "react-native"
import {BreathingDot, Gap, NavBack, Page, Pill, Press, SectionLabel, num} from "../../components/primitives"
import {elapsed} from "../../data/format"
import {hub, hubType, numeric} from "../../theme"
import {assistantExperience, type AssistantExperienceView} from "../../assistant-experience"
import {latestFrame, subscribeLatestFrames} from "../../activity-frames"
import type {VisualPreparationSnapshot} from "../../perception/visual-preparation"
import type {Hub} from "../context"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {NowText, ToolTimeline, useWorkbenchState, workbench} from "./ActivityNow"

const c = hub.color
const NOW_FALLBACK = "在看着，有事会说"

/**
 * 可乐's Experience, straight from the Runtime Workbench's Activity state: null while it only
 * chats (conversation-only Activity) and the moment its Activity stops (any reason).
 */
export function useAssistantExperience(): AssistantExperienceView | null {
  const state = useWorkbenchState()
  return useMemo(() => (state ? assistantExperience(state) : null), [state])
}
export function useAssistantPreparation(): VisualPreparationSnapshot {
  const state = useWorkbenchState()
  return state?.visualPreparation?.kind === "watch" ? state.visualPreparation : null
}
/** A local preview in the existing card position. It has no Activity, running indicator or stop action. */
export function PreparingAssistantExperienceCard({view}: {view: NonNullable<VisualPreparationSnapshot>}) {
  const frame = view.frame ? `data:${view.frame.mimeType};base64,${view.frame.data}` : undefined
  return (
    <View testID="preparing-assistant" style={{backgroundColor: c.card, borderRadius: hub.radius.card, paddingTop: 15, paddingHorizontal: 16, paddingBottom: 14, marginBottom: 10}}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.weak}} />
        <Text style={[hubType.row, {flex: 1, fontWeight: "600", color: c.ink}]}>可乐</Text>
        <Text testID="assistant-preparing-status" style={[hubType.meta, {color: c.sec}]}>正在准备</Text>
      </View>
      <Text numberOfLines={2} style={{marginTop: 9, fontSize: 13, lineHeight: 20, color: c.sec}}>{view.text}</Text>
      {frame && <Image testID="assistant-preparing-frame" accessibilityLabel="眼镜画面预览" source={{uri: frame}}
        style={{marginTop: 14, width: 120, height: 90, borderRadius: hub.radius.tile, backgroundColor: c.card}} resizeMode="cover" />}
    </View>
  )
}
function useLatestFrame(activityId: string | undefined) {
  return useSyncExternalStore(subscribeLatestFrames, () => latestFrame(activityId))
}
function useMinuteTick() {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])
}

/** 停下: ends 可乐's Experience (its Activity stops, the Hub puts the Experience away, the camera closes). */
async function stopAssistant(h: Hub, view: AssistantExperienceView): Promise<boolean> {
  const ok = await h.overlay.confirm(
    {title: `停下${view.name}？`, message: "它不再看眼镜画面，相机会关掉。刚才说过的还留在这里。", action_label: "停下"},
    "strong",
  )
  if (!ok) return false
  try {
    await workbench()?.stopActivity(view.activity)
    return true
  } catch (error) {
    void h.overlay.alert({title: error instanceof Error ? error.message : "没能停下，再试一次", actions: [{label: "好", role: "strong"}]})
    return false
  }
}

/** 正在发生: the same card as any running Experience; tap opens its run page. */
export function AssistantExperienceCard({hub: h, view, offline}: {hub: Hub; view: AssistantExperienceView; offline: boolean}) {
  useMinuteTick()
  const frame = useLatestFrame(view.activity.activity_id)
  const [busy, setBusy] = useState(false)
  return (
    <Press
      testID="happening-assistant"
      accessibilityRole="button"
      onPress={() => h.nav.push({name: "assistant-experience"})}
      style={{backgroundColor: c.card, borderRadius: hub.radius.card, paddingTop: 15, paddingHorizontal: 16, paddingBottom: 14, marginBottom: 10}}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        {offline ? <View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.weak}} /> : <BreathingDot />}
        <Text style={[hubType.row, {flex: 1, fontWeight: "600", color: c.ink}]}>{view.name}</Text>
        <Text style={[hubType.meta, numeric, {color: c.weak}]}>{num(elapsed(view.startedAt))}</Text>
      </View>
      <Text numberOfLines={1} style={{marginTop: 9, fontSize: 13, lineHeight: 20, color: c.sec}}>
        {`任务：${view.task ?? "陪着你"}`}
      </Text>
      <NowText testID="assistant-now" steps={view.steps} fallback={NOW_FALLBACK} style={{fontSize: 13, lineHeight: 20, color: c.sec}} />
      {frame && <Image testID="assistant-card-frame" accessibilityLabel="它正在看的画面" source={{uri: frame}}
        style={{marginTop: 14, width: 120, height: 90, borderRadius: hub.radius.tile, backgroundColor: c.card}} resizeMode="cover" />}
      <View style={{marginTop: 13, flexDirection: "row"}}>
        <Pill
          label="停下"
          variant="stop"
          testID="stop-assistant"
          busy={busy}
          onPress={async () => {
            setBusy(true)
            await stopAssistant(h, view)
            setBusy(false)
          }}
        />
      </View>
    </Press>
  )
}

/** 可乐's run page: what it took on and for how long, what it said, what it is looking at, 停下. */
export function AssistantExperiencePage({route: _route}: {route: HubRoute}) {
  const h = useHub()
  const view = useAssistantExperience()
  const frame = useLatestFrame(view?.activity.activity_id)
  const [busy, setBusy] = useState(false)
  useMinuteTick()
  // Ended (by 停下, quiet, replaced, glasses gone): nothing to show, back to 首页.
  useEffect(() => {
    if (!view) h.nav.back()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!view])
  if (!view) return null
  return (
    <View style={{flex: 1}}>
      <NavBack label="现在" onPress={h.nav.back} />
      <Page testID="assistant-experience" contentContainerStyle={{paddingTop: 6}}>
        <View style={{flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 2}}>
          <BreathingDot />
          <Text style={[hubType.cardTitle, {flex: 1, color: c.ink}]}>{view.name}</Text>
          <Text style={[hubType.meta, numeric, {color: c.weak}]}>{num(elapsed(view.startedAt))}</Text>
        </View>
        <Text style={{marginTop: 8, paddingHorizontal: 2, fontSize: 15, lineHeight: 22, color: c.ink}}>{`任务：${view.task ?? "陪着你"}`}</Text>
        <NowText steps={view.steps} fallback={NOW_FALLBACK} style={{marginTop: 4, paddingHorizontal: 2, fontSize: 13, lineHeight: 20, color: c.sec}} />
        {frame && (
          <Image
            testID="assistant-frame"
            accessibilityLabel="它正在看的画面"
            source={{uri: frame}}
            style={{marginTop: 14, width: 120, height: 90, borderRadius: hub.radius.tile, backgroundColor: c.card}}
            resizeMode="cover"
          />
        )}
        <Gap h={hub.space.group} />
        <SectionLabel title="它说过的" right={view.said.length || undefined} />
        {view.said.length ? (
          view.said.map((item) => (
            <Text key={item.id} style={{paddingHorizontal: 2, paddingVertical: 7, fontSize: 14, lineHeight: 21, color: item.done ? c.ink : c.sec}}>
              {item.text}
            </Text>
          ))
        ) : (
          <Text style={{paddingHorizontal: 2, fontSize: 13, lineHeight: 20, color: c.weak}}>还没说话，看到情况会告诉你。</Text>
        )}
        {view.steps.length > 0 && <Gap h={hub.space.group} />}
        <ToolTimeline steps={view.steps} />
        <View style={{marginTop: 22}}>
          <Pill
            label="停下"
            variant="stop"
            size="lg"
            testID="stop-assistant-page"
            busy={busy}
            onPress={async () => {
              setBusy(true)
              const stopped = await stopAssistant(h, view)
              setBusy(false)
              if (stopped) h.nav.root("experiences")
            }}
          />
        </View>
      </Page>
    </View>
  )
}
