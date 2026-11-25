import {Action, Body, Field, Heading} from "./ui"
import React, {useState} from "react"
import {Alert, Pressable, Text, TextInput, View, useColorScheme} from "react-native"
import {Directory, File} from "expo-file-system"
import {catalogAccount, installCatalogEntry} from "./catalog-native"
import {pickPackage, discardPackage} from "./package-native"
import type {CatalogEntry} from "../../../aios/packages/glass-contract/src/catalog-client"
import {appDataSessions} from "./data-sessions"
import {HttpDataProvider} from "./data-provider"
import {openLocalApp} from "./miniapps"
import {MiniappView, type OpenMiniapp} from "./MiniappView"
import {dark, light} from "./theme"
const errors: Record<string, string> = {
  invalid_service_address: "请填写 HTTPS 服务地址；本机调试可使用 http://127.0.0.1:4315。",
  invalid_credentials_format: "账号需 3–40 位字母、数字或 ._-，密码需 12–128 位。",
  username_unavailable: "这个账号名已使用。",
  invalid_credentials: "账号或密码不正确。",
  authentication_required: "请先登录。",
  session_expired: "登录已过期，请重新登录。",
  publisher_not_owner: "只有此应用的发布者能发布新版本。",
  publisher_changed: "签名与原发布者不一致。",
  version_conflict: "该版本已发布，不能覆盖。请提高版本号后重新打包。",
  signature_required: "商店只接受签名应用包。",
  digest_mismatch: "下载校验失败，请重试。",
}
export function StorePanel({view = "store", openServices}: {view?: "store" | "services"; openServices?(): void}) {
  const p = useColorScheme() === "dark" ? dark : light
  const [address, setAddress] = useState(catalogAccount.address())
  const [account, setAccount] = useState(catalogAccount.session())
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState("")
  const [entries, setEntries] = useState<CatalogEntry[]>([])
  const [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false)
  const [query, setQuery] = useState("")
  const [opened, setOpened] = useState<OpenMiniapp | null>(null)
  const [dataAddress, setDataAddress] = useState(""),
    [credential, setCredential] = useState("")
  const field = {
    minHeight: 48,
    padding: 12,
    borderWidth: 1,
    borderColor: p.line,
    borderRadius: 8,
    color: p.ink,
    marginVertical: 4,
  }
  const text = {color: p.ink}
  const button = (label: string, action: () => void, disabled = false) => (
    <Action label={label} onPress={action} secondary disabled={busy || disabled} />
  )
  const run = async (work: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setStatus("")
    try {
      await work()
    } catch (e) {
      const code = e instanceof Error ? e.message : ""
      setStatus(errors[code] ?? "操作失败，请检查服务连接后重试。已安装应用仍可使用。")
    } finally {
      setBusy(false)
    }
  }
  const connect = () => {
    catalogAccount.configure(address.trim())
    setAccount(catalogAccount.session())
    return catalogAccount.client()
  }
  const refresh = async () => {
    const client = connect()
    setEntries(await client.catalog())
    setStatus("商店已刷新。")
  }
  const authenticate = (mode: "register" | "login") =>
    void run(async () => {
      const client = connect(),
        next = await client.authenticate(mode, username, password)
      catalogAccount.set(next)
      setAccount(next)
      setPassword("")
      setStatus("已登录。登录状态仅保留在本次 Host 运行期间。")
      setEntries(await client.catalog())
    })
  const publish = () =>
    void run(async () => {
      const session = catalogAccount.session()
      if (!session) throw new Error("authentication_required")
      const candidate = await pickPackage()
      if (!candidate) return
      try {
        if (!candidate.signer) throw new Error("signature_required")
        const confirmed = await new Promise<boolean>((resolve) =>
          Alert.alert(
            "发布此版本？",
            `${candidate.manifest.name}\n${candidate.manifest.packageName} · ${candidate.version}\n发布后版本不可覆盖，应用包可公开下载。`,
            [
              {text: "取消", onPress: () => resolve(false)},
              {text: "发布", onPress: () => resolve(true)},
            ],
            {cancelable: false},
          ),
        )
        if (!confirmed) return
        const client = catalogAccount.client()
        try {
          await client.createApp(session.token, candidate.manifest.packageName, candidate.manifest.name, "")
        } catch (e) {
          if (!(e instanceof Error) || e.message !== "app_exists") throw e
        }
        const file = new File(new Directory(candidate.stage).parentDirectory, "package.zip")
        await client.publish(session.token, candidate.manifest.packageName, await file.bytes())
        setEntries(await client.catalog())
        setStatus("签名版本已发布，可从商店安装。")
      } finally {
        discardPackage(candidate)
      }
    })
  return (
    <View style={{backgroundColor: p.panel, borderRadius: 12, padding: 16, marginVertical: 8}}>
      <Heading>{view === "services" ? "商店账号" : "应用商店"}</Heading>
      <Text style={{color: p.muted, marginVertical: 8}}>
        {account ? `账号：${account.user.username}` : "本地匿名使用 · 登录后可发布应用"}
      </Text>
      {view === "services" && (
        <>
          <Field
            label="商店服务地址"
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="商店服务地址（HTTPS）"
            placeholderTextColor={p.muted}
            value={address}
            onChangeText={setAddress}
            editable={!busy}
          />
          {button("连接并刷新商店", () => void run(refresh), !address.trim())}
          {!account ? (
            <>
              <Field
                label="账号"
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="账号"
                placeholderTextColor={p.muted}
                value={username}
                onChangeText={setUsername}
              />
              <Field
                label="密码"
                secureTextEntry
                placeholder="密码（至少 12 位）"
                placeholderTextColor={p.muted}
                value={password}
                onChangeText={setPassword}
              />
              <View style={{flexDirection: "row"}}>
                {button("登录", () => authenticate("login"))}
                {button("创建账号", () => authenticate("register"))}
              </View>
            </>
          ) : (
            <View style={{flexDirection: "row", flexWrap: "wrap"}}>
              {button("选择签名包并发布", publish)}
              {button(
                "退出账号",
                () =>
                  void run(async () => {
                    const old = catalogAccount.session()
                    catalogAccount.clear()
                    setAccount(undefined)
                    setPassword("")
                    setOpened(null)
                    if (old) await catalogAccount.client().logout(old.token)
                    setStatus("已退出，资料访问已撤销。")
                  }),
              )}
            </View>
          )}
        </>
      )}
      {view === "store" && (
        <>
          {openServices && button("管理商店服务", openServices)}
          {button("刷新应用", () => void run(refresh), !address.trim())}
          <Field
            label="搜索应用"
            placeholder="搜索应用"
            placeholderTextColor={p.muted}
            value={query}
            onChangeText={setQuery}
          />
          {!entries.length && <Text style={{color: p.muted}}>连接商店后，这里显示已发布的应用。</Text>}
          {entries
            .filter((e) =>
              `${e.name} ${e.description} ${e.release.packageName}`.toLowerCase().includes(query.toLowerCase()),
            )
            .map((e) => (
              <View key={e.release.digest} style={{paddingVertical: 12, borderTopWidth: 1, borderColor: p.line}}>
                <Text style={{...text, fontSize: 18}}>
                  {e.name} · {e.release.version}
                </Text>
                <Text style={{color: p.muted}}>
                  {e.description || e.release.packageName} · {e.publisher}
                </Text>
                {!!e.actions?.length && (
                  <Text style={{color: p.muted}}>可调用操作：{e.actions.map((a) => a.description).join("、")}</Text>
                )}
                {button(
                  "验证并安装此版本",
                  () =>
                    void run(async () => {
                      await installCatalogEntry(e)
                      setStatus("安装完成，可打开应用。更新和回滚可在本地应用中管理。")
                    }),
                )}
                {button(
                  "打开已安装应用",
                  () => void run(async () => setOpened(await openLocalApp(e.release.packageName))),
                )}
              </View>
            ))}
        </>
      )}
      {busy && (
        <Text accessibilityLiveRegion="polite" style={text}>
          正在处理…
        </Text>
      )}
      {!!status && (
        <Text accessibilityLiveRegion="polite" style={{...text, marginVertical: 8}}>
          {status}
        </Text>
      )}
      {view === "services" && (
        <View style={{borderTopWidth: 1, borderColor: p.line, marginTop: 16, paddingTop: 16}}>
          <Text style={{...text, fontSize: 18}}>应用资料服务</Text>
          <Text style={{color: p.muted, marginVertical: 8}}>
            应用可请求使用你授权的资料。连接资料服务后，每次请求仍会说明用途并征求你的同意。
          </Text>
          <Field
            label="资料服务地址"
            autoCapitalize="none"
            placeholder="资料服务地址（HTTPS）"
            placeholderTextColor={p.muted}
            value={dataAddress}
            onChangeText={setDataAddress}
          />
          <Field
            label="资料服务凭据"
            autoCapitalize="none"
            secureTextEntry
            placeholder="连接器凭据（仅保留在内存）"
            placeholderTextColor={p.muted}
            value={credential}
            onChangeText={setCredential}
          />
          {button(
            "连接资料服务",
            () =>
              void run(async () => {
                appDataSessions.configure(new HttpDataProvider(dataAddress, credential))
                setCredential("")
                setStatus("资料服务已配置。应用仍需逐次请求授权。")
              }),
          )}
          {button("断开并撤销全部资料授权", () => {
            appDataSessions.configure()
            setCredential("")
            setStatus("已断开资料服务，已撤销全部资料授权。")
          })}
        </View>
      )}
      {opened && <MiniappView app={opened} close={() => setOpened(null)} />}
    </View>
  )
}
