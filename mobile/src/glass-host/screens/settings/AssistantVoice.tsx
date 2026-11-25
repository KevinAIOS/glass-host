import {requestError} from "../../data/request-error"
import React, {useEffect, useRef, useState} from "react"
import {ActivityIndicator, Image, Pressable, Text, View} from "react-native"
import {createAudioPlayer, type AudioPlayer} from "expo-audio"
import {createMMKV} from "react-native-mmkv"
import {Play, Square} from "lucide-react-native"
import {Card, CheckGlyph, EmptyState, FadeIn, ListRow, NavBack, Note, Page} from "../../components/primitives"
import {useQuery} from "../../data/store"
import type {AssistantPackageRow, AssistantSettings} from "../../data/types"
import {hub, hubType} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"
import {providerMark} from "./provider-marks"
import {glassesSamplePlayer, playSampleOnGlasses, sampleHttpError, type GlassesSamplePlayer} from "./voice-sample"

const c = hub.color
const flags = createMMKV({id: "aios.glass.assistant-voice"})
const DISCLOSED = "ai-voice-disclosed.v1"
const disclosed = () => {try {return flags.getBoolean(DISCLOSED) === true} catch {return false}}

/** The Gateway's address and device token (the sample is synthesized there, like every reply). */
function gatewayCredentials(): {baseUrl: string; token: string} | null {
  try {
    const host = require("../../runtime-host") as typeof import("../../runtime-host")
    return host.runtimeWorkbench.getConnectorCredentials() ?? null
  } catch {
    return null
  }
}

/** The native glasses output kola speaks through (absent on builds without it). */
function glassesPlayer(): GlassesSamplePlayer | undefined {
  try {
    return glassesSamplePlayer((require("@mentra/bluetooth-sdk/internal") as typeof import("@mentra/bluetooth-sdk/internal")).default)
  } catch {
    return undefined
  }
}

/** The settings meta line: which provider is in use now. */
export function assistantVoiceMeta(settings: AssistantSettings | undefined) {
  if (!settings) return undefined
  const row = settings.packages.find((p) => p.package_id === settings.package_id)
  return row ? providerMark(row.package_id, row.display_name).name : undefined
}

/**
 * One sample at a time, from the Gateway in exactly that voice (no fallback voice). With glasses
 * it plays where kola speaks, through kola's own output, so it neither takes audio focus from the
 * glasses microphone nor is heard as speech (see voice-sample.ts); otherwise on the phone.
 */
function useSample() {
  const player = useRef<AudioPlayer | null>(null)
  const glasses = useRef<GlassesSamplePlayer | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [loading, setLoading] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const stop = () => {
    generation.current++
    try {player.current?.remove()} catch {}
    player.current = null
    try {glasses.current?.stop()} catch {}
    glasses.current = null
    setPlaying(null)
    setLoading(null)
  }
  useEffect(() => stop, [])
  const play = async (row: AssistantPackageRow) => {
    stop()
    setError(null)
    const credentials = gatewayCredentials()
    if (!row.voice || !credentials) {
      setError("先连上 AIOS 才能试听")
      return
    }
    const mine = ++generation.current
    const url = new URL("/v1/voice/sample", credentials.baseUrl)
    url.searchParams.set("voice", row.voice)
    const headers = {Authorization: `Bearer ${credentials.token}`}
    setLoading(row.package_id)
    // First ask once (the Gateway caches the sample): a voice that is not set up yet says so here,
    // instead of the player failing silently.
    const response = await fetch(url.toString(), {headers}).catch(() => null)
    if (mine !== generation.current) return
    if (!response?.ok) {
      setLoading(null)
      setError(sampleHttpError(response?.status))
      return
    }
    await response.arrayBuffer().catch(() => undefined)
    if (mine !== generation.current) return
    const native = glassesPlayer()
    if (native) {
      glasses.current = native
      setLoading(null)
      setPlaying(row.package_id)
      const outcome = await playSampleOnGlasses(native, credentials, row.voice)
      if (mine !== generation.current) return
      // Played, stopped or failed: it is no longer on the speaker, nothing to stop.
      glasses.current = null
      if (outcome.kind !== "phone") {
        stop()
        if (outcome.kind === "error") setError(outcome.message)
        return
      }
      setPlaying(null)
    }
    const next = createAudioPlayer({uri: url.toString(), headers})
    player.current = next
    next.addListener("playbackStatusUpdate", (status) => {
      if (status.didJustFinish && player.current === next) stop()
    })
    setLoading(null)
    setPlaying(row.package_id)
    next.play()
  }
  return {playing, loading, error, play, stop}
}

/** 助手音色: which provider the assistant uses — its voice, and with it the whole package. */
export function AssistantVoice({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const q = useQuery("assistant-settings", (s) => s.api.assistantSettings())
  const [pending, setPending] = useState<string | null>(null)
  const sample = useSample()
  const settings = q.data
  const rows = settings?.packages.filter((p) => p.available) ?? []

  const choose = async (row: AssistantPackageRow) => {
    if (!settings || row.package_id === settings.package_id || pending) return
    if (!disclosed()) {
      await h.overlay.alert({
        title: "这是 AI 语音",
        message: "可乐说话的声音都是 AI 合成的，不是真人。选了哪一家，可乐就用那家的模型和声音。",
        actions: [{label: "知道了", role: "strong", value: "ok"}],
      })
      try {flags.set(DISCLOSED, true)} catch {}
    }
    setPending(row.package_id)
    try {
      await h.source().api.saveAssistantSettings(row.package_id)
      await q.reload()
    } catch (error) {
      await h.overlay.alert({title: error instanceof Error ? error.message : "没换成，稍后再试", actions: [{label: "好", role: "strong"}]})
    } finally {
      setPending(null)
    }
  }

  return (
    <View style={{flex: 1}}>
      <NavBack label="眼镜" onPress={() => {sample.stop();h.nav.back()}} />
      <Page>
        <View style={{paddingTop: 8, paddingBottom: 20}}>
          <Text accessibilityRole="header" style={{fontSize: 28, fontWeight: "600", letterSpacing: -0.84, lineHeight: 32, color: c.ink}}>
            助手音色
          </Text>
          <Text style={[hubType.meta, {marginTop: 6, color: c.weak}]}>可乐用哪一家，就用那家的声音</Text>
        </View>
        {q.error && !settings ? (
          <EmptyState title={requestError(q.error!).title} body={requestError(q.error!).body} action="重试" onAction={() => void q.reload()} />
        ) : settings && !settings.enabled ? (
          <EmptyState title="还不能换" body="现在只有可乐自己的声音。" />
        ) : settings ? (
          <FadeIn>
            <Card radius={hub.radius.tile}>
              {rows.map((row, i) => {
                const on = row.package_id === settings.package_id
                const mark = providerMark(row.package_id, row.display_name)
                const busy = sample.loading === row.package_id
                const playing = sample.playing === row.package_id
                return (
                  <ListRow
                    key={row.package_id}
                    testID={`assistant-voice-${row.package_id}`}
                    accessibilityLabel={`${mark.name}${on ? "，已选" : ""}`}
                    title={mark.name}
                    left={<Mark mark={mark} />}
                    pad={[12, 14]}
                    last={i === rows.length - 1}
                    onPress={() => void choose(row)}
                    right={
                      <View style={{flexDirection: "row", alignItems: "center", gap: 14}}>
                        {row.voice ? (
                          <Pressable
                            testID={`assistant-voice-sample-${row.package_id}`}
                            accessibilityRole="button"
                            accessibilityLabel={playing ? `停止试听${mark.name}` : `试听${mark.name}`}
                            hitSlop={10}
                            onPress={() => (playing ? sample.stop() : void sample.play(row))}
                            style={{width: 30, height: 30, borderRadius: 15, backgroundColor: c.fill2, alignItems: "center", justifyContent: "center"}}>
                            {busy ? <ActivityIndicator size="small" color={c.sec} /> : playing ? <Square size={12} color={c.ink} fill={c.ink} /> : <Play size={13} color={c.ink} fill={c.ink} />}
                          </Pressable>
                        ) : null}
                        {pending === row.package_id ? (
                          <ActivityIndicator size="small" color={c.accent} />
                        ) : on ? (
                          <View style={{width: 20, height: 20, borderRadius: 10, backgroundColor: c.accent, alignItems: "center", justifyContent: "center"}}>
                            <CheckGlyph />
                          </View>
                        ) : (
                          <View style={{width: 20, height: 20}} />
                        )}
                      </View>
                    }
                  />
                )
              })}
            </Card>
            {sample.error ? <Note style={{marginTop: 10, paddingHorizontal: 4, color: c.red}}>{sample.error}</Note> : null}
            <Note style={{marginTop: 12, paddingHorizontal: 4}}>
              换了之后，可乐下一句话就用新声音（正在说的那句先说完）；背后的模型下次叫可乐时才换。都是 AI 合成的声音。
            </Note>
          </FadeIn>
        ) : null}
      </Page>
    </View>
  )
}

function Mark({mark}: {mark: ReturnType<typeof providerMark>}) {
  const size = 30
  if (mark.logo)
    return <Image source={mark.logo} style={{width: size, height: size, borderRadius: hub.iconRadius(size)}} accessibilityElementsHidden />
  return (
    <View
      accessibilityElementsHidden
      style={{width: size, height: size, borderRadius: hub.iconRadius(size), backgroundColor: mark.color, alignItems: "center", justifyContent: "center"}}>
      <Text style={{color: c.white, fontSize: 11, fontWeight: "600"}}>{mark.badge}</Text>
    </View>
  )
}
