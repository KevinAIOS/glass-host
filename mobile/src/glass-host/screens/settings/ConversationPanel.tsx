import React, {useEffect, useMemo, useRef, useState, useSyncExternalStore} from "react"
import {AppState, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View} from "react-native"
import {WebView} from "react-native-webview"
import {currentSession, onSessionChange} from "../../data/account"
import {activitySlug, isAssistantSlug} from "../../assistant-experience"
import {runtimeWorkbench as runtime, runtimeVoice, setVoiceResident, latestNativePhoneTrace} from "../../runtime-host"
import {loadConversationData, overlayNativeConversation, parseNativeCodeGuardians, type ConversationData, type ConversationGuardian} from "../../diagnostics/conversation-data"
import {buildConversationHtml, encodeConversationPage, parseConversationAction, type ConversationPageInput,
  type GuardianFeed} from "../../diagnostics/conversation-html"
import {nativeCodeGroups} from "../../diagnostics/end-to-end"
import {mergeLiveConversation} from "../../diagnostics/conversation-live"
import {guardianReadBatch} from "../../diagnostics/guardian-session-selection"
import {realityTiming} from "../../diagnostics/reality-timing"
import {realityTimingAccount} from "../../diagnostics/reality-timing-account"
import type {ConversationMessage, SessionIdentity} from "../../../../../aios/packages/runtime-client/src/types"

const empty = (): ConversationPageInput => ({view: "chat", sessions: [], selectedSessionId: null,
  conversation: null, guardians: [], accountScope: currentSession()?.userId ?? "", live: true,
  loading: false, error: null, voiceActive: false})
const palette = {paper: "#fafbf8", green: "#315f48", ink: "#202922", line: "#e3e7df", fill: "#edf0e8", muted: "#788277"}
function nativeSnapshot() {
  return latestNativePhoneTrace()
}
/** Existing public history supplements guardian text by exact run only, never nearest time. */
async function guardianData(data: ConversationData, snapshot: ReturnType<typeof runtime.getSnapshot>, historyFor: (id: string) => Promise<ConversationMessage[]>) {
  if (!data.guardians.length) return data
  const live = snapshot.outputs[data.sessionId] ?? []
  const needsHistory = data.guardians.some(g => !g.replies.length && !live.some(o => g.outputIds.includes(o.output_id)))
  const history = needsHistory ? (await historyFor(data.sessionId)).filter(m => m.session_id === data.sessionId && m.role === "assistant").slice(-200) : []
  const guardians = data.guardians.map((g): ConversationGuardian => {
    if (g.replies.length) return g
    const exact = live.filter(o => g.outputIds.includes(o.output_id)).map(o => ({id: o.output_id, runId: o.run_id,
      text: o.text, firstTextAt: null}))
    if (exact.length) return {...g, replies: exact}
    const messages = history.filter(m => g.runIds.includes(m.run_id))
    if (g.outputIds.length !== 1 || messages.length !== 1) return g
    return {...g, replies: [{id: g.outputIds[0], runId: messages[0].run_id,
      text: messages[0].content_parts.filter(p => p.type === "text").map(p => p.text).join("\n"), firstTextAt: messages[0].created_at}]}
  })
  return {...data, guardians}
}

/** Opening/refreshing reads diagnostics only. Composer actions reuse the original voice/chat paths. */
export function ConversationPanel() {
  const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  const web = useRef<WebView>(null)
  const [page, setPage] = useState<ConversationPageInput>(empty)
  const [ready, setReady] = useState(false)
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const current = useRef(page)
  const mounted = useRef(true), epoch = useRef(0), busy = useRef(false)
  const abort = useRef<AbortController | null>(null)
  const followFocus = useRef(true), lastList = useRef(0), guardianCursor = useRef({priority: 0, history: 0})
  const source = useMemo(() => ({html: buildConversationHtml(empty()), baseUrl: "about:blank"}), [])
  function update(next: ConversationPageInput) {current.current = next; if (mounted.current) setPage(next)}
  const scope = () => JSON.stringify([currentSession()?.userId ?? "", runtime.getConnectorCredentials()?.baseUrl ?? "", runtime.getConnectorCredentials()?.deviceId ?? ""])

  async function load(refreshList = false) {
    if (busy.current) return
    const generation = ++epoch.current, account = scope(), controller = new AbortController()
    abort.current = controller; busy.current = true
    update({...current.current, loading: true, error: null, accountScope: account, reality: realityTiming.snapshot(realityTimingAccount())})
    const valid = () => mounted.current && generation === epoch.current && account === scope()
    try {
      const get = (path: string) => runtime.gateway<unknown>(path, undefined, "GET", controller.signal)
      const state = runtime.getSnapshot(), raw = nativeSnapshot(), codes = nativeCodeGroups(raw)
      const guardianActivities = Object.values(state.activities).filter(a => a && a.experience_mode === "guardian" &&
        !!a.experience_product_id && !isAssistantSlug(activitySlug(a)))
      const guardianIds = new Set(guardianActivities.map(a => a!.session_id))
      let sessions = current.current.sessions.filter(s => !s.id.startsWith("code:"))
      if (refreshList || !sessions.length || Date.now() - lastList.current > 30_000) {
        const response = await get("/api/v1/sessions")
        if (!Array.isArray(response)) throw new Error("INVALID_SESSION_LIST")
        const remote = response.filter((value): value is SessionIdentity => !!value && typeof value === "object" &&
          typeof value.session_id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value.session_id) && typeof value.title === "string")
        if (!valid()) return
        const focus = state.focus?.sessionId
        sessions = remote.filter(s => s.title !== "系统感知").slice(0, 100).map(s => ({id: s.session_id,
          title: s.title || "未命名会话", kind: guardianIds.has(s.session_id) ? "guardian" as const : "unknown" as const}))
        for (const id of [focus, ...guardianIds]) {
          const item = remote.find(s => s.session_id === id)
          if (item && item.title !== "系统感知" && !sessions.some(s => s.id === id)) sessions.unshift({id: item.session_id, title: item.title || "未命名会话", kind: guardianIds.has(item.session_id) ? "guardian" : "unknown"})
        }
        lastList.current = Date.now()
      }
      sessions = [...sessions, ...codes.map(g => ({id: g.id, title: g.title, kind: "guardian" as const}))]
      const focus = state.focus?.sessionId
      let selected = current.current.selectedSessionId
      if (current.current.view === "chat" && followFocus.current && focus && sessions.some(s => s.id === focus)) selected = focus
      if (!selected || !sessions.some(s => s.id === selected)) selected = sessions.find(s => s.kind !== "guardian")?.id ?? sessions[0]?.id ?? null
      if (!valid()) return
      let conversation = current.current.conversation
      let feeds: GuardianFeed[] = [...current.current.guardians]
      if (current.current.view === "chat") {
        conversation = selected && !selected.startsWith("code:") ? await loadConversationData(get, selected) : null
      } else {
        const {candidates, ids, cursor} = guardianReadBatch(selected, [...guardianIds], sessions.map(s => s.id), guardianCursor.current,
          feeds.filter(f => f.data?.guardians.length).map(f => f.sessionId))
        guardianCursor.current = cursor
        const results = await Promise.all(ids.map(async id => {
          const title = sessions.find(s => s.id === id)?.title ?? "守护提醒"
          try {return {sessionId: id, title, data: overlayNativeConversation(await guardianData(await loadConversationData(get, id), state, async sessionId => {
            if (!valid()) throw new Error("STALE_CONVERSATION_READ")
            const result = await get(`/api/v1/sessions/${encodeURIComponent(sessionId)}/history`)
            if (!Array.isArray(result)) throw new Error("INVALID_PUBLIC_HISTORY")
            return result.filter((row): row is ConversationMessage => !!row && typeof row === "object" &&
              row.session_id === sessionId && typeof row.run_id === "string" && Array.isArray(row.content_parts))
          }), raw)}}
          catch {return {sessionId: id, title, data: null, error: "暂时读取失败，请刷新重试。"}}
        }))
        const allowed = new Set(candidates)
        feeds = feeds.filter(f => !f.sessionId.startsWith("code:") && allowed.has(f.sessionId))
        for (const result of results) feeds = [...feeds.filter(f => f.sessionId !== result.sessionId), result]
        for (const group of codes) {
          const slug = group.id.slice(5)
          const title = state.experiences.find(p => p.product_id.endsWith(`:${slug}`))?.name ?? group.title
          feeds.push({sessionId: group.id, title, data: parseNativeCodeGuardians(raw, group.id, group.runIds)})
        }
      }
      if (!valid()) return
      if (current.current.view === "chat" && selected && !selected.startsWith("code:")) {
        const latest = runtime.getSnapshot()
        conversation = overlayNativeConversation(mergeLiveConversation(conversation, selected, latest.histories[selected] ?? [], latest.outputs[selected] ?? []), nativeSnapshot())
      }
      update({...current.current, sessions, selectedSessionId: selected, conversation, guardians: feeds,
        accountScope: account, reality: realityTiming.snapshot(realityTimingAccount()), loading: false, error: null, voiceActive: runtimeVoice.isActive()})
    } catch {
      if (valid()) update({...current.current, loading: false, error: "暂时读不到会话记录，请刷新重试。"})
    } finally {if (generation === epoch.current) {busy.current = false;abort.current = null}}
  }
  function cancelRead() {++epoch.current;abort.current?.abort();abort.current = null;busy.current = false}
  function reload(refreshList = false) {cancelRead();void load(refreshList)}
  useEffect(() => {
    mounted.current = true
    void load(true)
    const reset = () => {++epoch.current;abort.current?.abort();busy.current = false;lastList.current = 0;
      followFocus.current = true;guardianCursor.current = {priority: 0, history: 0};setDraft("");setSending(false);update(empty());if (currentSession()) void load(true)}
    const offAccount = onSessionChange(reset), offConnector = runtime.subscribeConnector(reset)
    const timer = setInterval(() => {if (current.current.live && AppState.currentState === "active") void load()}, 5000)
    const offApp = AppState.addEventListener("change", state => {
      if (state === "active" && current.current.live) void load(true)
      else if (state !== "active") {cancelRead();update({...current.current, loading: false})}
    })
    return () => {mounted.current = false;++epoch.current;abort.current?.abort();offAccount();offConnector();clearInterval(timer);offApp.remove()}
  }, [])
  useEffect(() => {
    let previousHistory: unknown, previousOutputs: unknown, previousSession: string | null = null, previousNative = ""
    const timer = setInterval(() => {
      const p = current.current, id = p.selectedSessionId
      if (!mounted.current || !p.live || p.view !== "chat" || !id || id.startsWith("code:") ||
          AppState.currentState !== "active" || p.accountScope !== scope()) return
      const latest = runtime.getSnapshot(), history = latest.histories[id], outputs = latest.outputs[id], raw = nativeSnapshot()
      if (id === previousSession && history === previousHistory && outputs === previousOutputs && raw === previousNative) return
      previousSession = id;previousHistory = history;previousOutputs = outputs;previousNative = raw
      update({...p, conversation: overlayNativeConversation(mergeLiveConversation(p.conversation, id, history ?? [], outputs ?? []), raw)})
    }, 250)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (ready) web.current?.injectJavaScript(`window.__AIOS_CONVERSATION_UPDATE__(${encodeConversationPage(page)});true;`)
  }, [page, ready])
  useEffect(() => {
    if (followFocus.current && current.current.view === "chat" && current.current.live && snapshot.focus?.sessionId &&
        current.current.selectedSessionId !== snapshot.focus.sessionId) reload(true)
  }, [snapshot.focus?.sessionId])
  async function send() {
    const value = draft.trim(), account = scope()
    if (!value || value.length > 16_000 || sending) return
    setSending(true)
    try {
      const selected = current.current.selectedSessionId
      if (selected && !selected.startsWith("code:") && runtime.getSnapshot().focus?.sessionId !== selected)
        await runtime.selectSession(selected)
      if (account !== scope()) return
      await runtime.submitRealtimeText(value)
      if (account !== scope()) return
      setDraft("");followFocus.current = true;reload(true)
    } catch {if (account === scope()) update({...current.current, error: "发送状态暂未确认，请先核对会话记录，避免重复发送。"})}
    finally {if (mounted.current && account === scope()) setSending(false)}
  }
  return <KeyboardAvoidingView style={{flex: 1, backgroundColor: palette.paper}} behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <WebView ref={web} source={source} style={{flex: 1, backgroundColor: palette.paper}}
      originWhitelist={["about:*"]} javaScriptEnabled domStorageEnabled={false} allowFileAccess={false}
      mixedContentMode="never" setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={request => request.url === "about:blank" || request.url === "about:srcdoc"}
      onLoadEnd={() => setReady(true)} onMessage={event => {
        const action = parseConversationAction(event.nativeEvent.data)
        if (!action) return
        if (action.type === "live") {const live = !current.current.live;if (!live) cancelRead();update({...current.current, live, loading: false});if (live) reload();return}
        if (action.type === "view") {update({...current.current, view: action.view});reload();return}
        if (action.type === "session") {
          if (!current.current.sessions.some(s => s.id === action.sessionId)) return
          followFocus.current = false
          guardianCursor.current = {priority: 0, history: 0}
          update({...current.current, selectedSessionId: action.sessionId, conversation: null});reload();return
        }
        reload(true)
      }} />
    {page.view === "chat" && <View style={{flexDirection: "row", alignItems: "center", gap: 10, borderTopWidth: 1,
      borderColor: palette.line, paddingHorizontal: 20, paddingTop: 13, paddingBottom: 16, backgroundColor: palette.paper}}>
      <TextInput testID="runtime-message-input" accessibilityLabel="发送给可乐的文字" multiline maxLength={16_000}
        value={draft} onChangeText={setDraft} placeholder="输入，或直接对可乐说话" placeholderTextColor={palette.muted}
        style={{flex: 1, backgroundColor: palette.fill, borderRadius: 17, paddingHorizontal: 16, paddingVertical: 12,
          minHeight: 46, maxHeight: 110, color: palette.ink, fontSize: 14}} />
      <Pressable testID={draft.trim() ? "runtime-send" : "runtime-voice-toggle"} accessibilityRole="button"
        accessibilityLabel={draft.trim() ? "发送消息" : runtimeVoice.isActive() ? "暂停语音" : "开启语音"}
        disabled={sending || (draft.trim().length > 0 && snapshot.connection !== "online")}
        onPress={() => {if (draft.trim()) {void send();return}
          const on = !runtimeVoice.isActive(), account = scope();setVoiceResident(on)
          const valid = () => mounted.current && account === scope()
          void (on ? runtimeVoice.start() : runtimeVoice.stop()).then(() => {if (valid()) update({...current.current, voiceActive: on})})
            .catch(() => {if (valid()) update({...current.current, error: "语音暂时无法切换，请检查眼镜连接。"})})}}
        style={{minWidth: 46, minHeight: 46, paddingHorizontal: 10, borderRadius: 16, alignItems: "center",
          justifyContent: "center", backgroundColor: palette.green, opacity: sending ? 0.5 : 1}}>
        <Text style={{color: "#fff", fontSize: 14}}>{sending ? "…" : draft.trim() ? "发送" : page.voiceActive ? "暂停" : "说话"}</Text>
      </Pressable>
    </View>}
  </KeyboardAvoidingView>
}
