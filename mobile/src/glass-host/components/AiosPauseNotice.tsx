import React, {useEffect, useState, useSyncExternalStore} from "react"
import {Pressable, Text, View} from "react-native"
import {getLocales} from "expo-localization"
import {getAiosRunState, subscribeAiosRunState} from "../aios-run-state"
import {setAiosPaused} from "../aios-runtime-control"
import {en, zh} from "../copy"
import {hub} from "../theme"

export function usePauseControl() {
  const state = useSyncExternalStore(subscribeAiosRunState, getAiosRunState)
  const copy = getLocales()[0]?.languageCode === "zh" ? zh : en
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [state.generation, state.phase])
  const actionable = state.phase === "paused" || state.phase === "pause_failed"
  const act = () => {
    if (!actionable) return
    try {setFailed(false); setAiosPaused(state.phase === "pause_failed")}
    catch {setFailed(true)}
  }
  const label = failed ? copy.failed : state.phase === "paused" ? copy.aiosPausedNotice :
    state.phase === "pause_failed" ? copy.aiosPauseFailed : state.phase === "initializing" ? copy.aiosControlMissing : copy.aiosPausing
  return {state, copy, failed, actionable, act, label}
}

/** Dismissal is explicit and only affects this UI, never the runtime pause gate. */
export function AiosPauseNotice({active}: {active: boolean}) {
  const {state, copy, failed, actionable, act, label} = usePauseControl()
  const [dismissed, setDismissed] = useState<number | null>(null)
  const visible = active && state.paused && (state.phase !== "paused" || dismissed !== state.generation || failed)
  if (!visible) return null
  return <View testID="aios-pause-notice" accessibilityLiveRegion="polite" style={{backgroundColor: hub.color.card, borderBottomWidth: 0.5, borderBottomColor: hub.color.line, paddingHorizontal: 22, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 12}}>
    {state.phase === "paused" && <Pressable accessibilityRole="button" accessibilityLabel={copy.aiosDismissNotice} onPress={() => setDismissed(state.generation)} hitSlop={10} style={{minWidth: 24, minHeight: 36, justifyContent: "center", alignItems: "center"}}><Text style={{fontSize: 18, color: hub.color.weak}}>×</Text></Pressable>}
    <Pressable accessibilityRole={actionable ? "button" : undefined} disabled={!actionable} onPress={act} style={{flex: 1, flexDirection: "row", alignItems: "center", gap: 12, minHeight: 36}}>
      <Text style={{flex: 1, fontSize: 13, color: hub.color.sec}}>{label}</Text>
      {actionable && <View style={{backgroundColor: hub.color.accent, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 7}}><Text style={{fontSize: 13, fontWeight: "500", color: hub.color.white}}>{state.phase === "pause_failed" ? copy.aiosRetryPause : copy.aiosResumeShort}</Text></View>}
    </Pressable>
  </View>
}
