import {isMiniappNavigation} from "./webview-policy"
import {AppDataBroker, type DataConsent} from "./data-broker"
import {DataConsentPanel} from "./DataConsentPanel"
import {appDataSessions} from "./data-sessions"
import {catalogAccount} from "./catalog-native"
import {currentPermissionManifest} from "./app-permissions-native"
import {ApplicationPermissions} from "./ApplicationPermissions"
import {localIdentity} from "./local-service-bridge"
import {currentSession, onSessionChange} from "./data/account"
import {useAppStatusStore} from "../../modules/engine/src/stores/apps"
import {declaredPermissions} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {AIOS_UI_BRIDGE} from "./aios-sdk-bridge"
import React, {useEffect, useRef, useState} from "react"
import {AppState, Modal, Pressable, Text, View, useColorScheme} from "react-native"
import {SafeAreaView} from "react-native-safe-area-context"
import {WebView} from "react-native-webview"
import {getMiniappEngine} from "../../modules/engine/src/services/MiniappEngine"
import {buildMentraUiShim} from "../../modules/engine/src/services/mentraUiShim"
import {buildMiniappGlobalsScript} from "../../modules/engine/src/utils/miniappGlobals"
import {dark, light} from "./theme"

export type OpenMiniapp = {packageName: string; uiUri: string; uiBaseDir: string}

/** Inherited UI protocol connected to the same native background context. */
export function MiniappView({app, close}: {app: OpenMiniapp; close(): void}) {
  const ref = useRef<WebView>(null)
  const palette = useColorScheme() === "dark" ? dark : light
  const binding = useRef<{route(raw: string): void; unbind(): void} | undefined>(undefined)
  const [error, setError] = useState("")
  const [permissionVersion, setPermissionVersion] = useState<string | null>(null)
  const [showPermissions, setShowPermissions] = useState(false)
  const engine = getMiniappEngine()
  const broker = useRef<AppDataBroker | undefined>(undefined)
  const [consent, setConsent] = useState<{request: DataConsent; decide(scopes: string[] | null): void} | null>(null)
  useEffect(() => {
    let active = true, detach: (() => void) | undefined
    const stopped = useAppStatusStore.subscribe((state, previous) => {
      const wasRunning = previous.apps.some(a => a.packageName === app.packageName && a.running)
      if (wasRunning && !state.apps.some(a => a.packageName === app.packageName && a.running)) broker.current?.revoke()
    })
    const stamp = catalogAccount.generation()
    const account = catalogAccount.session()
    const hubAccount = currentSession()
    const user = hubAccount ? `aios:${hubAccount.userId}` :
      account ? `${catalogAccount.address()}:${account.user.id}` : localIdentity.get()
    const stopOnAccountChange = onSessionChange((next) => {
      if (next?.userId === hubAccount?.userId) return
      broker.current?.revoke()
      close()
    })
    const expiry = account ? setTimeout(() => broker.current?.revoke(), Math.max(0, account.expiresAt - Date.now())) : undefined
    void currentPermissionManifest(app.packageName).then(manifest => {
      if (!active) return
      if (declaredPermissions(manifest).length && manifest.version) setPermissionVersion(manifest.version)
      const current = new AppDataBroker({
        identity: {user, app: app.packageName, version: manifest.version!, session: `ui_${Date.now()}_${Math.random().toString(36).slice(2)}`},
        provider: () => appDataSessions.provider(), declared: declaredPermissions(manifest).includes("USER_DATA"),
        current: async () => active && stamp === catalogAccount.generation() &&
          currentSession()?.userId === hubAccount?.userId &&
          (!account || account.expiresAt > Date.now()) &&
          useAppStatusStore.getState().apps.some(a => a.packageName === app.packageName && a.running) &&
          (await currentPermissionManifest(app.packageName)).version === manifest.version,
        consent: (request, signal) => new Promise(resolve => {
          const decide = (scopes: string[] | null) => { signal.removeEventListener("abort", abort); setConsent(null); resolve(scopes) }
          const abort = () => decide(null)
          if (signal.aborted) { resolve(null); return }
          signal.addEventListener("abort", abort, {once: true})
          setConsent({request, decide})
        }),
        deliver: reply => ref.current?.injectJavaScript(`window.__aiosDataReply && window.__aiosDataReply(${JSON.stringify(reply)});true;`),
      })
      broker.current = current
      detach = appDataSessions.attach(app.packageName, current)
    }).catch(() => setError("无法验证应用身份，请重新打开应用。"))
    return () => { active = false; stopped(); stopOnAccountChange(); clearTimeout(expiry); detach?.(); broker.current = undefined }
  }, [app.packageName])
  useEffect(() => {
    const current = engine?.uiRouter.bindWebView(app.packageName, (script) => ref.current?.injectJavaScript(script))
    binding.current = current
    const visibility = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        engine?.uiRouter.notifyReopen(app.packageName)
        engine?.router.probeForegroundLiveness(app.packageName)
      } else current?.route(JSON.stringify({type: "visibility", visible: false}))
    })
    return () => {
      visibility.remove()
      current?.unbind()
      if (binding.current === current) binding.current = undefined
    }
  }, [engine, app.packageName])
  const script =
    buildMiniappGlobalsScript({
      packageName: app.packageName,
      miniappLocal: true,
      colorScheme: palette === dark ? "dark" : "light",
      safeAreaInsets: {top: 0, bottom: 0, left: 0, right: 0},
    }) +
    "\n" +
    buildMentraUiShim({packageName: app.packageName}) +
    "\n" +
    AIOS_UI_BRIDGE
  return (
    <Modal onRequestClose={close}>
      <SafeAreaView style={{flex: 1, backgroundColor: palette.surface}}>
        <View style={{minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 24}}>
          <Pressable accessibilityRole="button" testID="miniapp-close-view" onPress={close} style={{minHeight: 48, justifyContent: "center"}}>
            <Text style={{color: palette.ink}}>← AIOS</Text>
          </Pressable>
          {permissionVersion && <Pressable accessibilityRole="button" accessibilityLabel="应用权限" onPress={() => setShowPermissions(value => !value)} style={{minHeight: 48, justifyContent: "center"}}>
            <Text style={{color: palette.ink}}>{showPermissions ? "返回 App" : "权限"}</Text>
          </Pressable>}
        </View>
        {!!error && (
          <Text accessibilityRole="alert" style={{color: palette.ink}}>
            {error}
          </Text>
        )}
        <Pressable accessibilityRole="button" onPress={() => appDataSessions.revoke(app.packageName)} style={{minHeight: 44, justifyContent: "center", paddingHorizontal: 24}}><Text style={{color: palette.muted}}>撤销本次资料授权</Text></Pressable>
        <View style={{flex: 1}}>
          <WebView
            ref={ref}
            source={{uri: `${app.uiUri}?aiosApp=${encodeURIComponent(app.packageName)}`}}
            originWhitelist={["file://*", "about:blank"]}
            allowFileAccess
            allowFileAccessFromFileURLs
            allowingReadAccessToURL={app.uiBaseDir}
            javaScriptEnabled
            domStorageEnabled
            allowsInlineMediaPlayback
            mediaPlaybackRequiresUserAction={false}
            injectedJavaScriptBeforeContentLoaded={script}
            injectedJavaScript={script}
            onShouldStartLoadWithRequest={(request) =>
              isMiniappNavigation(request.url, app.uiBaseDir)
            }
            onMessage={(event) => {
              const raw = event.nativeEvent.data
              let type: unknown
              try { type = JSON.parse(raw)?.type } catch {}
              if (type === "aios-data-v1") {
                if (broker.current) void broker.current.route(raw)
                else { try { const id = JSON.parse(raw).id; ref.current?.injectJavaScript(`window.__aiosDataReply && window.__aiosDataReply(${JSON.stringify({id, error: "session_not_ready"})});true;`) } catch {} }
              } else binding.current?.route(raw)
            }}
            onLoadStart={() => broker.current?.revoke()}
            onError={(event) => setError(event.nativeEvent.description)}
            onContentProcessDidTerminate={() => ref.current?.reload()}
            onRenderProcessGone={() => {
              ref.current?.reload()
            }}
          />
          {showPermissions && permissionVersion && <View style={{position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: palette.surface, paddingHorizontal: 24, paddingTop: 16}}>
            <ApplicationPermissions packageName={app.packageName} version={permissionVersion} onStopped={close} />
          </View>}
        </View>
        {consent && <DataConsentPanel key={consent.request.need.need} request={consent.request} decide={consent.decide} />}
      </SafeAreaView>
    </Modal>
  )
}
