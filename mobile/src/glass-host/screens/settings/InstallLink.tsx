import React, {useEffect, useMemo, useRef, useState} from "react"
import {Text, TextInput, View} from "react-native"
import {
  Card,
  CardButton,
  Gap,
  ListRow,
  NavBack,
  Note,
  Page,
  Pill,
  SectionLabel,
  Spinner,
} from "../../components/primitives"
import {
  channelLabel,
  describeRedeemError,
  initialPhase,
  inputProblem,
  parseInstallInput,
  tokenHint,
  type InstallPhase as Phase,
} from "../../data/install-link"
import {invalidate} from "../../data/store"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color
/** How long the 装好了 card stays before the Experience's own page opens. */
const OPEN_AFTER_MS = 1200

/**
 * 账号 → 开发者 → 安装测试版 (and `aios://install/<code>`). Console makes the
 * link; this page redeems it onto the signed-in account and this phone, then
 * opens the installed Experience.
 */
export function InstallLink({route}: {route: Extract<HubRoute, {name: "install-link"}>}) {
  const h = useHub()
  const [phase, setPhase] = useState<Phase>(() => initialPhase(route.token))
  const [text, setText] = useState("")
  const alive = useRef(true)
  useEffect(() => () => void (alive.current = false), [])

  const submit = (raw: string) => {
    const input = parseInstallInput(raw)
    if (input.kind === "token") setPhase({kind: "confirm", token: input.token})
    else setPhase({kind: "input", problem: inputProblem(input)})
  }
  const paste = async () => {
    try {
      const clip = require("expo-clipboard") as typeof import("expo-clipboard")
      const value = await clip.getStringAsync()
      setText(value.trim())
      if (value.trim()) submit(value)
      else setPhase({kind: "input", problem: "剪贴板是空的。先在 Console 里复制安装链接"})
    } catch {
      setPhase({kind: "input", problem: "读不到剪贴板，长按输入框粘贴"})
    }
  }
  const redeem = async (token: string) => {
    setPhase({kind: "redeeming", token})
    try {
      const result = await h.source().api.redeemInstallLink(token)
      if (!alive.current) return
      invalidate()
      setPhase({kind: "done", installed: result.installed})
    } catch (error) {
      if (!alive.current) return
      setPhase({kind: "failed", token, ...describeRedeemError(error)})
    }
  }
  const openInstalled = (slug: string) => h.nav.replace({name: "experience", slug})
  useEffect(() => {
    if (phase.kind !== "done") return
    const t = setTimeout(() => openInstalled(phase.installed.slug), OPEN_AFTER_MS)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])
  const again = () => {
    setText("")
    setPhase({kind: "input"})
  }

  return (
    <View style={{flex: 1}}>
      <NavBack label="返回" onPress={h.nav.back} />
      <Page>
        <Text
          accessibilityRole="header"
          style={[hubType.subTitle, {color: c.ink, paddingHorizontal: 2, paddingBottom: 8}]}>
          安装测试版
        </Text>
        <Note style={{paddingBottom: 18}}>
          在 Console 的「安装」页拿到链接或二维码，装到这台手机登录的账号上。链接 10 分钟内有效，只能用一次。
        </Note>

        {phase.kind === "input" && (
          <>
            <Card radius={hub.radius.tile} style={{padding: 14, gap: 10}}>
              <TextInput
                testID="install-link-input"
                value={text}
                onChangeText={setText}
                onSubmitEditing={() => submit(text)}
                placeholder="粘贴安装链接 aios://install/…"
                placeholderTextColor={c.placeholder}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
                style={[
                  numeric,
                  {fontSize: 15, color: c.ink, backgroundColor: c.bg, borderRadius: hub.radius.field, padding: 12},
                ]}
              />
              {phase.problem && (
                <Text testID="install-link-problem" style={{fontSize: 13, lineHeight: 20, color: c.red}}>
                  {phase.problem}
                </Text>
              )}
              <View style={{flexDirection: "row", gap: 10}}>
                <Pill
                  label="粘贴"
                  variant="fill"
                  size="md"
                  grow
                  testID="install-link-paste"
                  onPress={() => void paste()}
                />
                <Pill
                  label="扫码"
                  variant="fill"
                  size="md"
                  grow
                  testID="install-link-scan"
                  onPress={() => setPhase({kind: "scan"})}
                />
                <Pill label="下一步" size="md" grow testID="install-link-next" onPress={() => submit(text)} />
              </View>
            </Card>
          </>
        )}

        {phase.kind === "scan" && (
          <>
            <QrScanner
              onCode={(value) => {
                setText(value)
                submit(value)
              }}
            />
            <Gap h={12} />
            <CardButton
              label="不扫了，手动粘贴"
              testID="install-link-scan-cancel"
              onPress={() => setPhase({kind: "input"})}
            />
          </>
        )}

        {(phase.kind === "confirm" || phase.kind === "redeeming") && (
          <>
            <SectionLabel title="要安装的" />
            <Card radius={hub.radius.tile}>
              <ListRow
                title="安装码"
                right={<Text style={[numeric, hubType.row, {color: c.ink}]}>{tokenHint(phase.token)}</Text>}
                pad={[12, 14]}
              />
              <ListRow title="装到" meta="这台手机登录的账号" right={null} pad={[12, 14]} last />
            </Card>
            <Note style={{marginTop: 10, paddingHorizontal: 4}}>
              先对一下安装码和 Console 上的是不是同一个。名字、版本和通道装好后显示。
            </Note>
            <Gap h={20} />
            {phase.kind === "redeeming" ? (
              <View
                testID="install-link-progress"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 10,
                  paddingVertical: 12,
                }}>
                <Spinner />
                <Text style={[hubType.row, {color: c.sec}]}>正在安装…</Text>
              </View>
            ) : (
              <View style={{gap: 10}}>
                <Pill label="安装" size="lg" testID="install-link-redeem" onPress={() => void redeem(phase.token)} />
                <CardButton label="换一个链接" testID="install-link-change" onPress={again} />
              </View>
            )}
          </>
        )}

        {phase.kind === "done" && (
          <>
            <SectionLabel title="装好了" />
            <Card radius={hub.radius.tile}>
              <ListRow testID="install-link-name" title={phase.installed.name} right={null} pad={[12, 14]} />
              <ListRow
                title="版本"
                right={<Text style={[numeric, hubType.row, {color: c.ink}]}>{phase.installed.version}</Text>}
                pad={[12, 14]}
              />
              <ListRow
                title="通道"
                right={<Text style={[hubType.row, {color: c.ink}]}>{channelLabel(phase.installed.channel)}</Text>}
                pad={[12, 14]}
                last
              />
            </Card>
            <Note style={{marginTop: 10, paddingHorizontal: 4}}>马上打开它的页面。</Note>
            <Gap h={20} />
            <View style={{gap: 10}}>
              <Pill
                label="打开它"
                size="lg"
                testID="install-link-open"
                onPress={() => openInstalled(phase.installed.slug)}
              />
              <CardButton
                label="我的 Experience"
                testID="install-link-mine"
                onPress={() => h.nav.replace({name: "my-experiences"})}
              />
            </View>
          </>
        )}

        {phase.kind === "failed" && (
          <>
            <Card radius={hub.radius.tile} style={{padding: 16, gap: 6}}>
              <Text style={[hubType.cardTitle, {color: c.ink}]}>没装上</Text>
              <Text testID="install-link-error" style={[hubType.note, {color: c.sec}]}>
                {phase.message}
              </Text>
            </Card>
            <Gap h={20} />
            <View style={{gap: 10}}>
              {phase.retry && (
                <Pill label="再试一次" size="lg" testID="install-link-retry" onPress={() => void redeem(phase.token)} />
              )}
              <CardButton label="换一个链接" testID="install-link-change" onPress={again} />
            </View>
          </>
        )}
      </Page>
    </View>
  )
}

/**
 * The Console QR, read with expo-camera's barcode scanner (the same library the
 * miniapp developer scanner uses). Loaded lazily so tests and previews never
 * touch the camera module.
 */
function QrScanner({onCode}: {onCode(value: string): void}) {
  const camera = useMemo(() => {
    try {
      return require("expo-camera") as typeof import("expo-camera")
    } catch {
      return undefined
    }
  }, [])
  const [access, setAccess] = useState<"asking" | "granted" | "denied">("asking")
  const done = useRef(false)
  useEffect(() => {
    if (!camera) return
    let active = true
    camera.Camera.requestCameraPermissionsAsync()
      .then((p) => active && setAccess(p.granted ? "granted" : "denied"))
      .catch(() => active && setAccess("denied"))
    return () => {
      active = false
    }
  }, [camera])
  const box = {
    height: 300,
    borderRadius: hub.radius.tile,
    overflow: "hidden" as const,
    backgroundColor: c.ink,
    alignItems: "center" as const,
    justifyContent: "center" as const,
  }
  if (!camera)
    return (
      <Card radius={hub.radius.tile} style={{padding: 16}}>
        <Note>这台手机上用不了摄像头扫码，请手动粘贴链接。</Note>
      </Card>
    )
  if (access !== "granted")
    return (
      <View style={box}>
        <Text style={{fontSize: 14, color: c.white, textAlign: "center", paddingHorizontal: 24}}>
          {access === "asking"
            ? "正在打开摄像头…"
            : "没有摄像头权限。到系统设置里允许 AIOS 使用摄像头，或者手动粘贴链接"}
        </Text>
      </View>
    )
  const CameraView = camera.CameraView
  return (
    <View style={box}>
      <CameraView
        testID="install-link-camera"
        style={{position: "absolute", left: 0, right: 0, top: 0, bottom: 0}}
        facing="back"
        barcodeScannerSettings={{barcodeTypes: ["qr"]}}
        onBarcodeScanned={({data}) => {
          if (done.current) return
          done.current = true
          onCode(data)
        }}
      />
      <Text style={{position: "absolute", bottom: 14, fontSize: 13, color: c.white, opacity: 0.85}}>
        对准 Console 上的二维码
      </Text>
    </View>
  )
}
