import React, {useMemo, useState, useSyncExternalStore} from "react"
import {Text, TextInput, View} from "react-native"
import {Card, CardButton, Gap, ListRow, NavBack, Note, Page, SectionLabel} from "../../components/primitives"
import {currentSession} from "../../data/account"
import {defaultGatewayUrl, hasConfiguredGateway, workbenchError, type RuntimeWorkbenchController} from "../../runtime-workbench"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"

const c = hub.color

/** 连接状态, in the design's words. */
export function gatewayStatus(connection: "off" | "connecting" | "online" | "error", label: string, error: string | null) {
  switch (connection) {
    case "online":
      return {title: "已连接", meta: label ? `这台手机叫「${label}」` : "眼镜和 AIOS 说上话了"}
    case "connecting":
      return {title: "正在连接…", meta: "几秒钟"}
    case "error":
      return {title: "连不上", meta: error ?? "检查网络后重试"}
    default:
      return {title: "还没配对", meta: "配一次，以后登录就自动连上"}
  }
}

/** The Host's Gateway controller; loaded lazily so previews and tests do not touch native voice. */
function useRuntimeWorkbench(): RuntimeWorkbenchController {
  return useMemo(() => (require("../../runtime-host") as typeof import("../../runtime-host")).runtimeWorkbench, [])
}

/**
 * 设置 · Gateway. The phone talks to the glasses through a Gateway; this build
 * knows the public one (EXPO_PUBLIC_AIOS_GATEWAY_URL). Pairing happens once,
 * with the code the Gateway shows; after that a signed-in phone reconnects on
 * its own.
 */
export function Gateway() {
  const h = useHub()
  const runtime = useRuntimeWorkbench()
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot)
  const [address, setAddress] = useState(state.baseUrl || defaultGatewayUrl)
  const [code, setCode] = useState("")
  const [label, setLabel] = useState("我的手机")
  const [busy, setBusy] = useState<"pair" | "reconnect" | "disconnect" | null>(null)
  const status = gatewayStatus(state.connection, state.label, state.error)
  const signedIn = !!currentSession()
  const run = async (kind: NonNullable<typeof busy>, work: () => Promise<void>) => {
    setBusy(kind)
    try {
      await work()
    } catch (error) {
      void h.overlay.alert({title: workbenchError(error), actions: [{label: "好", role: "strong"}]})
    } finally {
      setBusy(null)
    }
  }
  const paired = state.connection !== "off" || !!state.label
  return (
    <View style={{flex: 1}}>
      <NavBack label="账号" onPress={h.nav.back} />
      <Page>
        <Text accessibilityRole="header" style={[hubType.pageTitle, {paddingTop: 8, paddingBottom: 18, color: c.ink}]}>
          Gateway
        </Text>
        <Card radius={hub.radius.tile}>
          <ListRow testID="gateway-status" title={status.title} meta={status.meta} right={null} pad={[12, 14]} />
          <ListRow title="地址" meta={(state.baseUrl || defaultGatewayUrl).replace(/^https?:\/\//, "")} titleStyle={numeric} right={null} pad={[12, 14]} last />
        </Card>
        {!signedIn && <Note style={{marginTop: 10, paddingHorizontal: 4}}>先登录，Gateway 才认得这台手机。</Note>}
        {paired ? (
          <>
            <Gap h={16} />
            <View style={{flexDirection: "row", gap: 10}}>
              <View style={{flex: 1}}>
                <CardButton label="断开" danger testID="gateway-disconnect" busy={busy === "disconnect"} onPress={() => void run("disconnect", () => runtime.disconnect())} />
              </View>
              <View style={{flex: 1}}>
                <CardButton label="重新连接" testID="gateway-reconnect" busy={busy === "reconnect"} onPress={() => void run("reconnect", () => runtime.reconnect())} />
              </View>
            </View>
          </>
        ) : (
          <>
            <Gap h={24} />
            <SectionLabel title="配对" right={hasConfiguredGateway ? "公网" : "局域网"} />
            <Card radius={hub.radius.tile} style={{padding: 14, gap: 10}}>
              <Field label="AIOS 地址" value={address} onChange={setAddress} placeholder={defaultGatewayUrl} testID="gateway-address" keyboardType="url" />
              <Field label="配对码" value={code} onChange={setCode} placeholder="Gateway 屏幕上的 6 位码" testID="gateway-code" secure />
              <Field label="手机名称" value={label} onChange={setLabel} placeholder="我的手机" testID="gateway-label" />
              <Note>配对码在电脑上运行 AIOS Gateway 时显示。配好一次，以后登录就自动连上。</Note>
            </Card>
            <Gap h={16} />
            <CardButton
              label="配对"
              testID="gateway-pair"
              busy={busy === "pair"}
              disabled={!address.trim() || !code.trim() || !label.trim() || !signedIn}
              onPress={() =>
                void run("pair", async () => {
                  await runtime.pair(address, code, label)
                  setCode("")
                })
              }
            />
          </>
        )}
      </Page>
    </View>
  )
}

function Field({label, value, onChange, placeholder, testID, secure, keyboardType}: {label: string; value: string; onChange(v: string): void; placeholder?: string; testID: string; secure?: boolean; keyboardType?: "url" | "default"}) {
  return (
    <View>
      <Text style={[hubType.section, {color: c.weak, paddingBottom: 6}]}>{label}</Text>
      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={c.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={secure}
        keyboardType={keyboardType ?? "default"}
        style={{fontSize: 15, color: c.ink, backgroundColor: c.bg, borderRadius: hub.radius.field, padding: 12}}
      />
    </View>
  )
}
