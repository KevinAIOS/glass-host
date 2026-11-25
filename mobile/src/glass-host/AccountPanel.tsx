import React, {useEffect, useMemo, useState, useSyncExternalStore} from "react"
import {Text} from "react-native"
import {Action, Body, Field, Footnote, Group, Heading, Row, usePalette} from "./ui"
import {RuntimeAccountController} from "./runtime-account"

export function AccountPanel({credentials, chinese = true, refresh, invalidate}: {
  credentials: {baseUrl: string; token: string}
  chinese?: boolean
  refresh(): Promise<void>
  invalidate?(): void
}) {
  const client = useMemo(() => new RuntimeAccountController(credentials), [credentials.baseUrl, credentials.token])
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot)
  const palette = usePalette()
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [now, setNow] = useState(Date.now())
  const [notice, setNotice] = useState<string | null>(null)
  const t = (zh: string, en: string) => chinese ? zh : en
  const account = state.account
  const cooldown = Math.max(0, Math.ceil(((account?.retryAfter ?? 0) - now) / 1000))
  const errors: Record<string, string> = {
    account_not_configured: t("此 Gateway 尚未配置账号登录。", "Account sign-in is not configured on this Gateway."),
    account_sign_in_required: t("请先登录 AIOS 账号。", "Sign in to your AIOS account first."),
    account_email_invalid: t("请输入有效的邮箱地址。", "Enter a valid email address."),
    account_code_invalid: t("验证码不正确，请检查邮件后重试。", "Check the code in your email and try again."),
    account_code_expired: t("验证码已过期，请重新发送。", "The code expired. Request a new one."),
    account_rate_limited: t("发送过于频繁，请稍后重试。", "Please wait before requesting another code."),
    account_auth_unavailable: t("暂时无法读取账号状态，请稍后重试。", "Account service is unavailable. Try again shortly."),
    account_challenge_required: t("账号服务需要额外验证，请在 AIOS 网页完成登录。", "Complete the additional verification in the AIOS web app."),
    account_captcha_required: t("账号服务需要人机验证，请在 AIOS 网页完成验证，或联系 Gateway 配置者。", "Complete CAPTCHA in the AIOS web app, or contact the Gateway owner."),
    invalid_account_request: t("请检查邮箱和验证码后重试。", "Check your email address and code, then try again."),
    account_request_superseded: t("这次登录已取消，请重新操作。", "This sign-in was cancelled. Start again when ready."),
    account_handoff_expired: t("电脑登录链接已过期，请重新生成。", "The computer sign-in link expired. Generate another link."),
  }
  useEffect(() => {
    setEmail(""); setCode(""); setNotice(null)
    void client.load()
    return () => client.dispose()
  }, [client])
  useEffect(() => {
    if (account?.status === "code_sent" && account.email) setEmail(account.email)
    setNow(Date.now())
    if (!account?.retryAfter && !state.handoff?.expiresAt) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [account?.email, account?.status, account?.retryAfter, state.handoff?.expiresAt])
  const refreshLibrary = async () => {
    try {await refresh()} catch {setNotice(t("账号已更新；Experience 列表暂未刷新，请稍后重试。", "Account updated. Refresh the Experience library when the connection returns."))}
  }
  return <>
    <Heading>{t("AIOS 账号", "AIOS account")}</Heading>
    <Body>{t("登录后可安装和管理 Experience。文字对话、相机与已授权资料可继续使用。", "Sign in to install and manage Experiences. Chat, camera and authorized data remain available.")}</Body>
    {state.error && <Body error>{errors[state.error] ?? errors.account_auth_unavailable}</Body>}
    {notice && <Footnote>{notice}</Footnote>}
    {account?.status === "signed_in" ? <>
      <Group><Row title={account.email || t("已登录", "Signed in")} value={t("已登录", "Signed in")} /></Group>
      <Action label={t("退出账号", "Sign out")} secondary id="account-logout" busy={state.busy === "logout"} disabled={!!state.busy}
        onPress={() => {setNotice(null); invalidate?.(); void client.logout().then(async result => {if (result) {setEmail(""); setCode(""); await refreshLibrary()}})}} />
    </> : account?.configured ? <>
      <Field label={t("邮箱", "Email")} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoCorrect={false}
        editable={!state.busy && account.status !== "code_sent"} placeholder="you@example.com" testID="account-email" />
      {account.status === "code_sent" && <>
        <Footnote>{t("验证码已发送，请查看收件箱。", "A code was sent. Check your inbox.")}</Footnote>
        <Field label={t("邮件验证码", "Email code")} value={code} onChangeText={setCode} keyboardType="number-pad" textContentType="oneTimeCode"
          autoComplete="sms-otp" maxLength={10} editable={!state.busy} testID="account-code" />
        <Action label={t("验证并登录", "Verify and sign in")} id="account-verify" busy={state.busy === "verify"} disabled={!!state.busy || !/^\d{6,10}$/.test(code.trim())}
          onPress={() => {setNotice(null); invalidate?.(); void client.verify(account.email || email, code).then(async result => {setCode(""); if (result?.status === "signed_in") {setEmail(""); await refreshLibrary()}})}} />
      </>}
      <Action label={cooldown ? t(`${cooldown} 秒后可重发`, `Resend in ${cooldown}s`) : account.status === "code_sent" ? t("重新发送验证码", "Resend code") : t("发送验证码", "Send code")}
        id="account-send-code" secondary={account.status === "code_sent"} busy={state.busy === "otp"} disabled={!!state.busy || cooldown > 0 || !email.trim()}
        onPress={() => {setNotice(null); setCode(""); void client.sendCode(email)}} />
      {account.status === "code_sent" && <Action label={t("换一个邮箱", "Use another email")} secondary disabled={!!state.busy}
        onPress={() => {setCode(""); setEmail(""); invalidate?.(); void client.logout().then(async result => {if (result) await refreshLibrary()})}} />}
    </> : <Footnote>{account ? errors.account_not_configured : t("正在读取账号状态…", "Loading account status…")}</Footnote>}
    {account?.configured && <>
      <Action label={t("使用电脑上已登录的 AIOS", "Use AIOS signed in on your computer")} secondary id="account-handoff"
        busy={state.busy === "handoff"} disabled={!!state.busy}
        onPress={() => {setNotice(null); void client.createHandoff()}} />
      {state.handoff && (state.handoff.expiresAt > now ? <>
        <Footnote>{t("长按复制下面的链接，在已登录 AIOS 的电脑浏览器打开并确认。链接有效期为 2 分钟，确认后回到这里刷新登录状态。", "Press and hold to copy this link, then open it in the computer browser where AIOS is signed in and confirm. It expires after 2 minutes. Return here and refresh sign-in status afterward.")}</Footnote>
        <Text selectable testID="account-handoff-url" accessibilityLabel={state.handoff.url}
          style={{fontSize: 14, lineHeight: 21, color: palette.primary, marginHorizontal: 16, marginBottom: 12}}>{state.handoff.url}</Text>
        <Footnote>{t("两端会共用这次登录会话；任一端退出后，另一端可能需要重新登录。", "Both devices share this sign-in session. Signing out on either may require signing in again on the other.")}</Footnote>
      </> : <Footnote>{errors.account_handoff_expired}</Footnote>)}
    </>}
    <Action label={t("刷新登录状态", "Refresh sign-in status")} secondary id="account-refresh" busy={state.busy === "load"} disabled={!!state.busy}
      onPress={() => {setNotice(null); invalidate?.(); void client.load().then(async result => {
        if (result?.status === "signed_in") {setEmail(""); setCode("")}
        if (result) await refreshLibrary()
      })}} />
  </>
}
