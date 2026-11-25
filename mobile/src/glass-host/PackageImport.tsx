import {Action, Body} from "./ui"
import React, {useEffect, useRef, useState} from "react"
import {Alert, Pressable, Text, View, useColorScheme} from "react-native"
import {getLocales} from "expo-localization"
import {discardPackage, packageManager, pickPackage} from "./package-native"
import type {PackageCandidate} from "./package-manager"
import {finishSideload} from "./sideload"
import {prepareSideload, writeSideloadReceipt} from "./sideload-native"
import {launchLocalApp, startLocalMiniapps} from "./miniapps"
import {dark, light} from "./theme"

export function packageError(error: unknown, zh: boolean): string {
  const code = error instanceof Error ? error.message : String(error)
  const messages: Record<string, [string, string]> = {
    invalid_archive: ["安装包格式无效，请重新打包。", "Invalid archive. Rebuild the package."],
    archive_too_large: ["安装包过大，压缩包上限为 64 MB。", "Package exceeds the 64 MB archive limit."],
    invalid_manifest: ["应用清单无效，请检查 miniapp.json。", "Invalid miniapp.json manifest."],
    invalid_version: ["应用版本号无效。", "Invalid application version."],
    incompatible_version: [
      "应用要求的 SDK 或 Host 版本与当前版本不兼容。",
      "The required SDK or Host version is incompatible.",
    ],
    invalid_signature: ["安装包签名无效，未进行安装。", "Invalid package signature. Nothing was installed."],
    signature_required: ["商店应用必须具有有效签名。", "Catalog packages require a valid signature."],
    release_mismatch: ["安装包与所选发布版本不一致。", "The package does not match the selected release."],
    invalid_release: ["发布信息无效，请重新获取。", "Invalid release information. Obtain it again."],
    invalid_registry: [
      "应用记录损坏，已阻止安装和启动。请保留数据并联系支持。",
      "App records are corrupt. Installation and launch are blocked. Preserve your data and contact support.",
    ],
    recovery_required: [
      "上次操作尚未恢复完成，请重新打开 AIOS 后重试。",
      "Recovery is incomplete. Restart AIOS and retry.",
    ],
    digest_mismatch: ["应用文件校验失败，请重新获取安装包。", "File verification failed. Obtain a fresh package."],
    publisher_changed: ["签名与已安装的发布者不一致，更新已拒绝。", "Publisher signature changed. Update rejected."],
    version_conflict: [
      "此版本已存在其他内容，请使用新的版本号。",
      "This version already has different content. Use a new version.",
    ],
    already_installed: [
      "此安装包已存在，可在版本列表中切换。",
      "Already installed. Switch versions in the version list.",
    ],
    older_version: [
      "不能用旧包覆盖当前版本，请从版本列表回滚。",
      "Cannot overwrite with an older package. Use the version list.",
    ],
    unmanaged_package_conflict: [
      "已有同名旧应用，请先卸载后再导入。",
      "A legacy app uses this identifier. Uninstall it before importing.",
    ],
    package_disabled: ["应用已禁用，请先启用。", "Enable this app before starting it."],
    start_failed: ["新版本未能启动，已尝试恢复旧版本。", "The new version did not start. Recovery was attempted."],
    installed_package_corrupt: [
      "本地应用文件已损坏，应用已禁用。可回滚或卸载。",
      "Installed files are corrupt. The app is disabled; roll back or uninstall.",
    ],
  }
  return (
    messages[code]?.[zh ? 0 : 1] ??
    (zh
      ? "操作未完成，请检查安装包和本地存储后重试。"
      : "Operation failed. Check the package and local storage, then retry.")
  )
}

export function PackageImport({
  changed,
  sideload,
  consumed,
}: {
  changed(): void
  sideload?: string | null
  consumed?(): void
}) {
  const zh = getLocales()[0]?.languageCode === "zh"
  const palette = useColorScheme() === "dark" ? dark : light
  const [candidate, setCandidate] = useState<PackageCandidate | null>(null)
  const current = useRef<PackageCandidate | null>(null)
  const mounted = useRef(true)
  const working = useRef(false)
  const incoming = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("")
  const clear = () => {
    if (incoming.current) {
      try {
        writeSideloadReceipt({schema: 1, token: incoming.current, state: "rejected"})
      } catch (error) {
        console.warn("AIOS sideload receipt failed", error)
      }
      incoming.current = null
    }
    if (current.current) {
      try {
        discardPackage(current.current)
      } catch (e) {
        console.warn("AIOS package staging cleanup failed", e)
      }
    }
    current.current = null
    if (mounted.current) setCandidate(null)
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!working.current) clear()
    }
  }, [])
  useEffect(() => {
    if (!sideload || working.current) return
    if (incoming.current === sideload) {
      consumed?.()
      if (current.current)
        writeSideloadReceipt({
          schema: 1,
          token: sideload,
          state: "staged",
          packageName: current.current.manifest.packageName,
        })
      return
    }
    const token = sideload
    consumed?.()
    working.current = true
    setBusy(true)
    clear()
    setError("")
    setStatus("")
    void startLocalMiniapps()
      .then(() => prepareSideload(token))
      .then((selected) => {
        if (!mounted.current) {
          discardPackage(selected)
          writeSideloadReceipt({schema: 1, token, state: "rejected"})
          return
        }
        incoming.current = token
        current.current = selected
        setCandidate(selected)
      })
      .catch((e) => {
        if (mounted.current) setError(packageError(e, zh))
      })
      .finally(() => {
        working.current = false
        if (mounted.current) setBusy(false)
      })
  }, [sideload, busy])
  const text = {color: palette.ink, fontSize: 16, lineHeight: 25} as const
  const button = (id: string, label: string, action: () => void) => (
    <Action id={id} label={label} onPress={action} disabled={busy} secondary={id === "package-discard"} />
  )
  const pick = async () => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError("")
    setStatus("")
    clear()
    try {
      await startLocalMiniapps()
      const selected = await pickPackage()
      if (!mounted.current) {
        if (selected) discardPackage(selected)
        return
      }
      current.current = selected
      setCandidate(selected)
    } catch (e) {
      console.warn("AIOS package operation failed", e)
      clear()
      if (mounted.current) setError(packageError(e, zh))
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const install = async () => {
    if (!candidate || working.current || current.current !== candidate) return
    working.current = true
    setBusy(true)
    setError("")
    setStatus("")
    try {
      const token = incoming.current
      incoming.current = null
      if (token)
        await finishSideload(token, candidate.manifest.packageName, {
          install: () => packageManager.install(candidate),
          launch: () => launchLocalApp(candidate.manifest.packageName),
          receipt: writeSideloadReceipt,
        })
      else await packageManager.install(candidate)
      clear()
      if (mounted.current) {
        setStatus(`${candidate.manifest.name} ${candidate.version} ${zh ? "已安装" : "installed"}`)
        changed()
      }
    } catch (e) {
      console.warn("AIOS package operation failed", e)
      clear()
      if (mounted.current) setError(packageError(e, zh))
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
      else clear()
    }
  }
  return (
    <View style={{gap: 12, marginVertical: 12}}>
      {!candidate && (
        <Body>
          {zh
            ? "选择 AIOS 应用安装包。安装前可以检查应用名称、版本和来源。"
            : "Choose an AIOS app package. Review its name, version and source before installing."}
        </Body>
      )}
      {button(
        "package-import",
        busy ? (zh ? "正在处理安装包…" : "Processing package…") : zh ? "从文件导入应用" : "Import app from file",
        () => void pick(),
      )}
      {!!status && (
        <Text accessibilityLiveRegion="polite" style={text}>
          {status}
        </Text>
      )}
      {!!error && (
        <Text testID="package-error" accessibilityRole="alert" style={{...text, color: palette.error}}>
          {error}
        </Text>
      )}
      {candidate && (
        <View style={{gap: 12, backgroundColor: palette.panel, borderRadius: 16, padding: 18}}>
          <Text style={{...text, fontWeight: "600"}}>
            {candidate.manifest.name} · {candidate.version}
          </Text>
          <Text selectable style={{...text, color: palette.muted}}>
            {candidate.manifest.packageName}
          </Text>
          <Text style={text}>
            {candidate.signer
              ? zh
                ? "签名校验通过；发布者身份未经认证。"
                : "Signature verified; publisher identity is not certified."
              : zh
              ? "未签名的本地开发包，仅安装可信来源的应用。"
              : "Unsigned local development package. Install only from a trusted source."}
          </Text>
          {candidate.signer && (
            <Text selectable style={{...text, color: palette.muted}}>
              {zh ? "签名公钥：" : "Signing key: "}
              {candidate.signer}
            </Text>
          )}
          {incoming.current && (
            <Text style={text}>
              {zh
                ? "开发工具发送的应用，确认安装后将在本机启动。"
                : "Sent by the development tool. This app will start locally after you approve installation."}
            </Text>
          )}
          {button("package-confirm", zh ? "安装此版本" : "Install this version", () =>
            Alert.alert(
              zh ? "信任并安装此应用？" : "Trust and install this app?",
              zh
                ? "此包的代码将在本机运行，并可能访问眼镜能力。更新会保留旧版本供回滚。"
                : "This code will run locally and may access glasses capabilities. Updates keep the previous version for rollback.",
              [
                {text: zh ? "取消" : "Cancel", style: "cancel"},
                {text: zh ? "安装" : "Install", onPress: () => void install()},
              ],
            ),
          )}
          {button("package-discard", zh ? "取消导入" : "Discard import", clear)}
        </View>
      )}
    </View>
  )
}
