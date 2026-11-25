import {x3Audio, type X3AudioPeer} from "../../x3/audio"
import {isX3AudioPeer} from "../../x3/audio-route"
import {hostPermissions} from "../../platform"
import React, {useEffect, useRef, useState} from "react"
import {Animated, Easing, Text, View} from "react-native"
import * as Haptics from "expo-haptics"
import {GlassesArtwork} from "../../GlassesArtwork"
import {Chevron, FadeIn, GlassesGlyph, Pill, Press, ProgressBar, TextLink} from "../../components/primitives"
import {nativeDriver, progressHold, useReducedMotion} from "../../components/motion"
import {deviceGateway, useDevices, type Candidate, type Pairing, type PairingProfile} from "../../data/device"
import {glassesHasArtwork} from "../../glasses-model"
import {hub as tokens, hubType, numeric} from "../../theme"
import type {Hub} from "../context"

const c = tokens.color
const metaModels = [
  "Ray-Ban Meta（Gen 1 / Gen 2）",
  "Ray-Ban Meta Blayzer Optics",
  "Ray-Ban Meta Scriber Optics",
  "Oakley Meta HSTN",
  "Oakley Meta Vanguard",
  "Meta Ray-Ban Display",
  "",
  "支持语音与相机功能。",
  "Meta Ray-Ban Display 暂不含屏幕显示。",
].join("\n")

/**
 * 配对 · 底部弹卡 (SETPairSearch / SETPairFound / P0PairConnect / P1PairNotFound /
 * P2PairLowBattery / P2PairThirdParty; SETPairAdd with options.add). One sheet
 * that follows the device gateway from searching to connected.
 */
export function openPairing(hub: Hub, options: {add?: boolean; profile?: PairingProfile} = {}) {
  const gateway = deviceGateway()
  if (options.profile) gateway.search(options.profile)
  hub.overlay.sheet(
    (close) => <PairingSheet add={!!options.add} initialProfile={options.profile} close={close}
      showMetaModels={() => void hub.overlay.alert({title: "Meta 系列支持型号", message: metaModels,
        actions: [{label: "知道了", role: "strong", value: "ok"}]})} />,
    () => {
      // Pulled down (先不管) while a step is still going: stop it.
      if (deviceGateway().snapshot().pairing.step !== "idle") deviceGateway().cancelPairing()
    },
  )
}

type Shown = Exclude<Pairing, {step: "idle"}>

function PairingSheet({add, initialProfile, close, showMetaModels}: {add: boolean; initialProfile?: PairingProfile; close(): void; showMetaModels(): void}) {
  const [profile, setProfile] = useState<PairingProfile | undefined>(initialProfile)
  const select = (next: PairingProfile) => {setProfile(next); deviceGateway().search(next)}
  if (!profile) return (
    <View testID="pair-select-device" style={{marginTop: 2}}>
      <Title title={add ? "连接哪一副新眼镜？" : "连接哪一副眼镜？"} meta="选择你要连接的眼镜" />
      <View style={{marginTop: 22, gap: 12}}>
        <DeviceChoice name="Meta 系列" detail="Ray-Ban Meta · Oakley Meta" profile="aios.device.meta-rayban" testID="pair-select-meta"
          onInfo={showMetaModels} onPress={() => select("aios.device.meta-rayban")} />
        <DeviceChoice name="雷鸟 X3 Pro" profile="aios.device.rayneo-x3-pro" testID="pair-select-x3" onPress={() => select("aios.device.rayneo-x3-pro")} />
        <TextLink label="先不连接" color={c.sec} testID="pair-select-cancel" onPress={close} />
      </View>
    </View>
  )
  return <PairingFlow key={profile} close={close} changeType={() => {deviceGateway().cancelPairing(); setProfile(undefined)}} />
}

function DeviceChoice({name, detail, profile, testID, onPress, onInfo}: {
  name: string; detail?: string; profile: PairingProfile; testID: string; onPress(): void; onInfo?(): void
}) {
  if (onInfo) return <View style={{flexDirection: "row", alignItems: "center",
    borderBottomWidth: tokens.size.hairline, borderBottomColor: c.line}}>
    <Press testID={testID} accessibilityRole="button" accessibilityLabel={`${name}，${detail}`}
      onPress={onPress} outerStyle={{flex: 1}}
      style={{minHeight: 82, paddingVertical: 12, paddingHorizontal: 4, flexDirection: "row", alignItems: "center", gap: 12}}>
      <GlassesArtwork width={100} name={name} profile={profile} />
      <View style={{flex: 1}}>
        <Text style={[hubType.row, {color: c.ink}]}>{name}</Text>
        <Text style={[hubType.meta, {color: c.weak, marginTop: 3}]}>{detail}</Text>
      </View>
    </Press>
    <Press testID={`${testID}-models`} accessibilityRole="button" accessibilityLabel={`${name}支持哪些型号`}
      onPress={onInfo} style={{width: 44, height: 44, alignItems: "center", justifyContent: "center"}}>
      <View style={{width: 18, height: 18, borderRadius: 9, borderWidth: tokens.size.hairline, borderColor: c.weak,
        alignItems: "center", justifyContent: "center"}}>
        <Text style={{fontSize: 12, lineHeight: 16, fontWeight: "600", color: c.weak}}>i</Text>
      </View>
    </Press>
    <Press testID={`${testID}-continue`} accessibilityRole="button" accessibilityLabel={`连接${name}`}
      onPress={onPress} style={{width: 28, height: 82, alignItems: "center", justifyContent: "center"}}><Chevron /></Press>
  </View>
  return <Press testID={testID} accessibilityRole="button" accessibilityLabel={name} onPress={onPress}
    style={{minHeight: 82, paddingVertical: 12, paddingHorizontal: 4, flexDirection: "row", alignItems: "center", gap: 12,
      borderBottomWidth: tokens.size.hairline, borderBottomColor: c.line}}>
    <GlassesArtwork width={100} name={name} profile={profile} />
    <Text style={[hubType.row, {flex: 1, color: c.ink}]}>{name}</Text>
    <Chevron />
  </Press>
}

function PairingFlow({close, changeType}: {close(): void; changeType(): void}) {
  const {pairing, pairingProfile, devices, gateway} = useDevices()
  const metaPair = pairingProfile === "aios.device.meta-rayban"
  const x3Pair = pairingProfile === "aios.device.rayneo-x3-pro"
  // The step on screen: the last non-idle one. When connecting finishes the
  // gateway goes back to idle; the full bar stays for progressHold, then closes.
  const last = useRef<Shown>({step: "searching"})
  const lastCandidate = useRef<Candidate | undefined>(undefined)
  const finishing = useRef(false)
  const seen = useRef(false)
  let shown: Shown = pairing.step === "idle" ? last.current : pairing
  const done =
    pairing.step === "idle" && last.current.step === "connecting" && devices.some((d) => d.phase === "connected" && d.id === (last.current as {candidate: Candidate}).candidate.id)
  if (done) shown = {...(last.current as Extract<Shown, {step: "connecting"}>), progress: 1}
  if (pairing.step !== "idle") {
    last.current = pairing
    if ("candidate" in pairing) lastCandidate.current = pairing.candidate
    seen.current = true
  }
  const felt = useRef(new Set<string>())
  const hapticKey = shown.step === "found" ? `found:${shown.candidate.id}`
    : done && shown.step === "connecting" ? `connected:${shown.candidate.id}` : null
  useEffect(() => {
    if (!hapticKey || felt.current.has(hapticKey)) return
    felt.current.add(hapticKey)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
  }, [hapticKey])
  const idle = pairing.step === "idle" && seen.current
  useEffect(() => {
    if (!idle || finishing.current || (done && x3Pair)) return
    finishing.current = true
    if (!done) return close() // cancelled somewhere else
    const t = setTimeout(close, progressHold)
    return () => clearTimeout(t)
  }, [idle, done, close, x3Pair])

  const cancel = () => {
    gateway.cancelPairing()
    close()
  }
  if (done && (lastCandidate.current?.profile ?? pairingProfile) === "aios.device.rayneo-x3-pro")
    return <X3AudioPicker close={close} candidate={lastCandidate.current} />
  return (
    <View testID={`pair-${shown.step}`} style={{marginTop: 2}}>
      <FadeIn deps={[shown.step]}>
        {(shown.step === "searching" || shown.step === "searching-long") && (
          <>
            <View style={{height: 132, alignItems: "center", justifyContent: "center", gap: 16}}>
              <GlassesGlyph width={120} color={c.handle} />
              <SearchDots />
            </View>
            <Title top={10} title="正在查找附近的眼镜" meta={shown.step === "searching-long" ? "还在查找，请保持眼镜开机并靠近手机" : x3Pair ? "请先在雷鸟AR眼镜App完成配对，再打开眼镜上的 AIOS 并开启配对" : "请保持眼镜开机并靠近手机"} />
          </>
        )}
        {shown.step === "not-found" && (
          <>
            <View style={{height: 132, alignItems: "center", justifyContent: "center"}}>
              <View style={{filter: [{grayscale: 1}], opacity: 0.28}}>
                {lastCandidate.current ? <Art candidate={lastCandidate.current} /> : <GlassesGlyph width={120} color={c.handle} />}
              </View>
            </View>
            <Title
              top={10}
              title={shown.reason === "permission" ? "需要附近设备权限" : shown.reason === "authorization" ? metaPair ? "请在 Meta AI 中授权" : "请完成眼镜授权" : shown.reason === "connect" ? "连接没成功" : "没找到眼镜"}
              meta={shown.reason === "permission"
                ? "允许 AIOS 使用附近设备，才能搜索真实眼镜"
                : shown.reason === "authorization"
                  ? metaPair ? "按 Meta AI 的提示允许 AIOS 使用眼镜，返回后再试一次" : "按眼镜厂商的提示允许 AIOS 使用设备，返回后再试一次"
                : shown.reason === "connect"
                  ? metaPair ? "确认眼镜已在 Meta AI 中配对，再试一次" : "确认眼镜开机、蓝牙已开启，并靠近手机，再试一次"
                  : metaPair ? "先在 Meta AI 中配对这副 Meta 眼镜，并保持眼镜开机、靠近手机" : x3Pair ? "请先在雷鸟AR眼镜App完成配对，再打开眼镜上的 AIOS，开启配对后重试" : "请按眼镜的配对指引准备设备，保持开机并靠近手机"}
            />
            <Actions primary={shown.reason === "authorization" ? metaPair ? "去 Meta AI 授权" : "继续授权" : "再找一次"} primaryID="pair-retry" onPrimary={() => gateway.search()} onLater={cancel} />
            <View style={{marginTop: 12, alignItems: "center"}}><TextLink label="换一种眼镜" color={c.sec} testID="pair-change-type" onPress={changeType} /></View>
          </>
        )}
        {shown.step === "found" && (
          <>
            <Art candidate={shown.candidate} />
            <Title
              title={shown.candidate.name}
              meta={shown.candidate.maker ? `就在附近 · ${shown.candidate.maker}` : "就在附近"}
              metaTop={5}
            />
            <Actions
              primary="连接"
              primaryID="pair-connect"
              onPrimary={() => gateway.connect((shown as Extract<Shown, {step: "found"}>).candidate)}
              onLater={cancel}
            />
          </>
        )}
        {shown.step === "low-battery" && (
          <>
            <Art candidate={shown.candidate} />
            <Title
              title={shown.candidate.name}
              meta={`电量只剩 ${shown.candidate.battery ?? 0}%，先放回盒子充 10 分钟\n充上电它会自己再弹出来`}
            />
            <View style={{marginTop: 22}}>
              <Pill size="lg" variant="fill" label="好" testID="pair-ok" onPress={cancel} />
            </View>
          </>
        )}
        {shown.step === "connecting" && (
          <>
            <Art candidate={shown.candidate} />
            <Title title={shown.progress >= 1 ? "连上了" : `正在连接 ${shown.candidate.name}`} meta={shown.progress >= 1 ? "眼镜已经可以使用" : shown.candidate.profile === "aios.device.rayneo-x3-pro" ? "如眼镜出现确认提示，请轻点一次镜腿" : "请保持眼镜开机并靠近手机"} />
            <View style={{marginTop: 18, marginHorizontal: 30}} accessibilityLabel={`已完成 ${Math.round(shown.progress * 100)}%`}>
              <ProgressBar value={shown.progress} initialValue={0} />
            </View>
            <View style={{marginTop: 22, alignItems: "center"}}>
              <TextLink label="取消" color={c.sec} testID="pair-cancel" onPress={cancel} />
            </View>
          </>
        )}
      </FadeIn>
    </View>
  )
}

/** The original pairing artwork has three dots; light them from left to right. */
function SearchDots() {
  const reduceMotion = useReducedMotion()
  const dots = useRef([new Animated.Value(1), new Animated.Value(0.55), new Animated.Value(0.25)]).current
  useEffect(() => {
    if (reduceMotion) {
      dots.forEach((dot, index) => dot.setValue([1, 0.55, 0.25][index]))
      return
    }
    dots.forEach((dot) => dot.setValue(0.35))
    const pulse = (dot: Animated.Value) => Animated.sequence([
      Animated.timing(dot, {toValue: 1, duration: 300, easing: Easing.inOut(Easing.ease), useNativeDriver: nativeDriver}),
      Animated.timing(dot, {toValue: 0.35, duration: 300, easing: Easing.inOut(Easing.ease), useNativeDriver: nativeDriver}),
    ])
    const animation = Animated.loop(Animated.sequence(dots.map(pulse)))
    animation.start()
    return () => animation.stop()
  }, [dots, reduceMotion])
  return (
    <View style={{height: 8, flexDirection: "row", alignItems: "center", gap: 7}} accessibilityLabel="正在查找眼镜">
      {dots.map((opacity, index) => (
        <Animated.View key={index} style={{width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent, opacity}} />
      ))}
    </View>
  )
}

/** Product image on white; glasses without a product render get the line drawing. */
function Art({candidate}: {candidate: Candidate}) {
  return (
    <View style={{height: 132, borderRadius: tokens.radius.tile, backgroundColor: c.card, alignItems: "center", justifyContent: "center"}}>
      {glassesHasArtwork(candidate.name, candidate.profile) ? (
        <GlassesArtwork width={238} name={candidate.name} profile={candidate.profile} />
      ) : (
        <GlassesGlyph width={120} color={c.sec} />
      )}
    </View>
  )
}

function Title({title, meta, top = 16, metaTop = 6}: {title: string; meta: string; top?: number; metaTop?: number}) {
  return (
    <View style={{marginTop: top, alignItems: "center"}}>
      <Text accessibilityRole="header" style={[hubType.sheetTitle, {color: c.ink, textAlign: "center"}]}>
        {title}
      </Text>
      <Text style={[numeric, {marginTop: metaTop, fontSize: 13, lineHeight: 21, color: c.weak, textAlign: "center"}]}>{meta}</Text>
    </View>
  )
}

function Actions({primary, primaryID, onPrimary, onLater}: {primary: string; primaryID: string; onPrimary(): void; onLater(): void}) {
  return (
    <View style={{marginTop: 22}}>
      <View>
        <Pill size="lg" label={primary} testID={primaryID} onPress={onPrimary} />
      </View>
      <View style={{marginTop: 12, alignItems: "center"}}>
        <TextLink label="现在不" color={c.sec} testID="pair-later" onPress={onLater} />
      </View>
    </View>
  )
}


export function openX3AudioPairing(hub: Hub) {
  hub.overlay.sheet(close => <X3AudioPicker close={close} />)
}

/** Complete audio in the same pairing sheet, using the already verified native route.
 * No scan, new capture controller or per-status retry is introduced here. */
function X3AudioPicker({close, candidate}: {close(): void; candidate?: Candidate}) {
  const {devices, activeId} = useDevices()
  const device = devices.find(value => value.id === activeId)
  const artwork = candidate ?? {id: device?.id ?? "x3", name: device?.name ?? "雷鸟 X3 Pro",
    profile: device?.profile ?? "aios.device.rayneo-x3-pro"}
  const [peers, setPeers] = useState<X3AudioPeer[]>([])
  const [error, setError] = useState("")
  const [mode, setMode] = useState<"connecting" | "selection" | "error">("connecting")
  const live = useRef(true)
  const working = useRef(false)
  const attempt = useRef(0)
  const target = useRef(x3Audio.selectionTarget())
  const currentSelection = () => {
    const current = x3Audio.selectionTarget(), original = target.current
    return !!(live.current && current && original && current.deviceId === original.deviceId &&
      current.nativeId === original.nativeId && current.session === original.session)
  }
  const connect = async (peer?: X3AudioPeer) => {
    if (working.current) return
    target.current ??= x3Audio.selectionTarget()
    working.current = true
    const epoch = ++attempt.current
    const current = () => currentSelection() && epoch === attempt.current
    setMode("connecting"); setError(""); setPeers([])
    try {
      if (!current()) throw new Error("眼镜连接已变化，请重新连接")
      const ids = ["aios.permission.microphone", "aios.permission.speaker"] as const
      const granted = await Promise.all(ids.map(id => hostPermissions.isGranted(id)))
      if (!current()) return
      const missing = ids.filter((_, index) => !granted[index])
      if (missing.length && !await hostPermissions.grant(missing)) throw new Error("请允许使用麦克风和播放声音，才能完成连接")
      if (!current()) return
      const result = peer ? (await x3Audio.select(peer, current), "associated") : await x3Audio.autoAssociate(current)
      if (!current()) return
      if (result === "associated") {close(); return}
      if (result === "selection-required") {
        const nearby = await x3Audio.peers()
        if (!current()) return
        setPeers(nearby.filter(value => isX3AudioPeer(value) && value.hfpConnected))
        setMode("selection")
      } else {
        setError(result === "not-found" ? "请先在雷鸟AR眼镜App完成这副眼镜的配对，再重试连接" : "眼镜声音未能自动接通，请保持佩戴后重试连接")
        setMode("error")
      }
    } catch (err) {
      if (live.current && epoch === attempt.current) {
        const message = err instanceof Error ? err.message : ""
        setError(message.startsWith("X3_") ? "眼镜连接已变化，请重新连接" : message || "这次未能完成连接，请再试一次")
        setMode("error")
      }
    } finally {if (epoch === attempt.current) working.current = false}
  }
  useEffect(() => {
    live.current = true
    void connect()
    return () => {live.current = false; ++attempt.current; working.current = false}
  }, [])
  return <View testID="pair-x3-audio" style={{marginTop: 2}}>
    <Art candidate={artwork} />
    <Title title={mode === "connecting" ? `正在连接 ${artwork.name}` : mode === "selection" ? "选择这副眼镜" : "连接还没完成"}
      meta={mode === "connecting" ? "正在完成连接，请稍等片刻" : mode === "selection" ? "找到多副雷鸟眼镜，请确认你正在连接的这一副" : error} />
    {mode === "connecting" ? <>
      <View style={{marginTop: 18, marginHorizontal: 30}}><ProgressBar value={0.9} initialValue={0.7} /></View>
      <View style={{marginTop: 22, alignItems: "center"}}><TextLink label="取消" color={c.sec} onPress={close} /></View>
    </> : <>
      {mode === "selection" && <View style={{marginTop: 22, gap: 12}}>
        {peers.map(peer => <Press key={peer.address} testID={`pair-x3-audio-${peer.address}`} accessibilityRole="button"
          accessibilityLabel={peer.name} onPress={() => void connect(peer)}
          style={{minHeight: tokens.space.rowMin, flexDirection: "row", alignItems: "center", gap: 12,
            paddingVertical: 12, borderBottomWidth: tokens.size.hairline, borderBottomColor: c.line}}>
          <Text style={[hubType.row, {color: c.ink, flex: 1}]}>{peer.name}</Text><Chevron />
        </Press>)}
      </View>}
      <View style={{marginTop: 22}}><Pill size="lg" label="重试连接" testID="pair-x3-audio-retry" onPress={() => void connect()} /></View>
      <View style={{marginTop: 12, alignItems: "center"}}><TextLink label="取消" color={c.sec} onPress={close} /></View>
    </>}
  </View>
}
