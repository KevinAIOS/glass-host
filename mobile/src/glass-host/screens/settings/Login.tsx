import React, {useEffect, useRef, useState} from "react"
import {BackHandler, Platform, Pressable, Text, TextInput, View} from "react-native"
import {KeyboardAvoidingView} from "react-native-keyboard-controller"
import {useSafeAreaInsets} from "react-native-safe-area-context"
import Svg, {Path} from "react-native-svg"
import {useOverlay} from "../../components/overlay"
import {BackArrow, CheckGlyph, FadeIn, Pill, TextLink} from "../../components/primitives"
import {isCode, isPhoneNumber, maskPhone, requestCode, signIn as signInRequest} from "../../data/account"
import {hub, numeric} from "../../theme"

const c = hub.color

// The sign-in itself lives in data/account.ts: real requests to the backend,
// which accepts any well-formed code until a sign-in service is picked.
export {isCode, isPhoneNumber, maskPhone} from "../../data/account"

type Step = "quick" | "phone" | "code"

/**
 * 登录 (P0Login on iOS, P0LoginAndroid). For now phone number + code is the
 * working path on both platforms; 本机号码一键登录 and Apple are shown on iOS as
 * drawn but are not available yet. The phone number lives only in this
 * component's state: never logged, never stored.
 */
export function Login({onSignedIn}: {onSignedIn(): void}) {
  const overlay = useOverlay()
  const insets = useSafeAreaInsets()
  const [step, setStep] = useState<Step>(Platform.OS === "android" ? "phone" : "quick")
  const [phone, setPhone] = useState("")
  const [code, setCode] = useState("")
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [left, setLeft] = useState(0)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    [],
  )
  useEffect(() => {
    if (left <= 0) return
    const t = setTimeout(() => setLeft((s) => s - 1), 1000)
    return () => clearTimeout(t)
  }, [left])

  // One step back: code → phone (both platforms), phone → quick (iOS only; Android starts at phone).
  // The phone number is kept so a typo can be fixed without retyping.
  const back: Step | null = step === "code" ? "phone" : step === "phone" && Platform.OS !== "android" ? "quick" : null
  useEffect(() => {
    if (!back) return
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setStep(back)
      return true
    })
    return () => sub.remove()
  }, [back])

  const say = (title: string, message?: string) =>
    overlay.alert({title, message, actions: [{label: "好", role: "strong"}]})
  const unavailable = async () => {
    await say("暂时还不能用，先用手机号登录")
    setStep("phone")
  }
  const sendCode = async () => {
    if (!isPhoneNumber(phone)) return void say("手机号不对", "输入 11 位手机号")
    if (!agreed) return void say("先同意《用户协议》和《隐私政策》", "勾选下面的「我已阅读并同意」再继续")
    setBusy(true)
    try {
      const seconds = await requestCode(phone)
      if (!alive.current) return
      setCode("")
      setLeft(seconds)
      setStep("code")
    } catch (error) {
      if (alive.current) say("没有发出去", error instanceof Error ? error.message : "再试一次")
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const signIn = async () => {
    if (!isCode(code)) return void say("验证码不对", "输入短信里的 6 位数字")
    setBusy(true)
    try {
      await signInRequest(phone, code)
      if (!alive.current) return
      onSignedIn()
    } catch (error) {
      if (!alive.current) return
      setCode("")
      say("验证码不对", error instanceof Error ? error.message : "再看一下短信里的 6 位数字")
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return (
    <KeyboardAvoidingView
      testID="login"
      behavior="padding"
      style={{flex: 1, backgroundColor: c.bg, paddingTop: insets.top, paddingHorizontal: hub.space.page}}>
      {back && (
        <Pressable
          testID="login-back"
          accessibilityRole="button"
          accessibilityLabel="返回"
          hitSlop={8}
          onPress={() => setStep(back)}
          style={{position: "absolute", top: insets.top + 4, left: hub.space.page - 12, zIndex: 1, width: 44, height: 44, alignItems: "center", justifyContent: "center"}}>
          <BackArrow color={c.ink} size={22} />
        </Pressable>
      )}
      <View style={{flex: 1, alignItems: "center", justifyContent: "center", paddingBottom: 20}}>
        <Text accessibilityRole="header" style={{marginTop: 0, fontSize: 28, lineHeight: 36, fontWeight: "600", letterSpacing: -0.84, color: c.ink}}>
          登录
        </Text>
        <Text style={{marginTop: 10, maxWidth: 270, fontSize: 14, lineHeight: 24, color: c.sec, textAlign: "center"}}>
          用一个账号，你的眼镜、Experience 和它们替你做的事，换手机也都还在。
        </Text>
      </View>

      <FadeIn deps={[step]} style={{paddingBottom: insets.bottom + (step === "quick" ? 8 : 24)}}>
        {step === "quick" && (
          <View style={{gap: 12}}>
            {/* The masked 本机号码 line (138 **** 5678) needs the carrier SDK; left out until 一键登录 exists. */}
            <Wide label="本机号码一键登录" testID="login-quick" onPress={unavailable} />
            <Wide label="通过 Apple 登录" testID="login-apple" onPress={unavailable} black />
            <Pressable testID="login-other" accessibilityRole="button" onPress={() => setStep("phone")} style={{paddingTop: 4, alignItems: "center"}}>
              <Text style={{fontSize: 14, color: c.sec}}>用其他手机号</Text>
            </Pressable>
            <Text style={{paddingTop: 10, textAlign: "center", fontSize: 11, lineHeight: 19, color: c.weak}}>
              登录即表示同意<Text style={{color: c.sec}}>《用户协议》</Text>和<Text style={{color: c.sec}}>《隐私政策》</Text>
            </Text>
          </View>
        )}
        {step === "phone" && (
          <View style={{gap: 14}}>
            <Field>
              <Text style={[numeric, {fontSize: 16, fontWeight: "500", color: c.ink}]}>+86</Text>
              <View style={{width: 1, height: 18, backgroundColor: c.fill}} />
              <TextInput
                testID="login-phone"
                value={phone}
                onChangeText={(t) => setPhone(t.replace(/\D/g, "").slice(0, 11))}
                placeholder="输入手机号"
                placeholderTextColor={c.weak}
                selectionColor={c.accent}
                keyboardType="number-pad"
                textContentType="telephoneNumber"
                autoComplete="tel"
                maxLength={11}
                accessibilityLabel="手机号"
                style={[numeric, {flex: 1, fontSize: 16, color: c.ink, paddingVertical: 0}]}
              />
            </Field>
            {/* Nothing to tap until there is a number and the agreement is ticked; no alert to dismiss. */}
            <Wide label="获取验证码" testID="login-send" onPress={sendCode} busy={busy} disabled={!isPhoneNumber(phone) || !agreed} />
            <Pressable
              testID="login-agree"
              accessibilityRole="checkbox"
              accessibilityState={{checked: agreed}}
              onPress={() => setAgreed((a) => !a)}
              hitSlop={14}
              style={{flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8, paddingTop: 8, minHeight: 32}}>
              <View
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 9,
                  borderWidth: agreed ? 0 : 1.3,
                  borderColor: c.weak,
                  backgroundColor: agreed ? c.accent : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}>
                {agreed && <CheckGlyph size={11} />}
              </View>
              <Text style={{fontSize: 12, lineHeight: 19, color: c.weak}}>
                我已阅读并同意<Text style={{color: c.sec}}>《用户协议》</Text>和<Text style={{color: c.sec}}>《隐私政策》</Text>
              </Text>
            </Pressable>
          </View>
        )}
        {step === "code" && (
          <View style={{gap: 14}}>
            <Text style={[numeric, {textAlign: "center", fontSize: 12, lineHeight: 19, color: c.weak}]}>
              验证码已发到 +86 {maskPhone(phone)}
            </Text>
            <Field>
              <TextInput
                testID="login-code"
                value={code}
                onChangeText={(t) => setCode(t.replace(/\D/g, "").slice(0, 6))}
                placeholder="输入 6 位验证码"
                placeholderTextColor={c.weak}
                selectionColor={c.accent}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="sms-otp"
                autoFocus
                maxLength={6}
                accessibilityLabel="验证码"
                onSubmitEditing={signIn}
                style={[numeric, {flex: 1, fontSize: 16, letterSpacing: code ? 2 : 0, color: c.ink, paddingVertical: 0}]}
              />
              {left > 0 ? (
                <Text style={[numeric, {fontSize: 13, color: c.weak}]}>{left} 秒后重新发送</Text>
              ) : (
                <TextLink label="重新发送" size={13} testID="login-resend" onPress={() => void sendCode()} />
              )}
            </Field>
            <Wide label="登录" testID="login-submit" onPress={signIn} busy={busy} disabled={!isCode(code)} />
          </View>
        )}
      </FadeIn>
    </KeyboardAvoidingView>
  )
}

function Field({children}: React.PropsWithChildren) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        height: 54,
        paddingHorizontal: 20,
        borderRadius: hub.radius.pill,
        backgroundColor: c.card,
        borderWidth: 1,
        borderColor: c.fill,
      }}>
      {children}
    </View>
  )
}

/** Full-width 14pt-tall pill: solid 赭色, or black for Apple. */
function Wide({
  label,
  onPress,
  testID,
  black,
  busy,
  disabled,
}: {
  label: string
  onPress(): void
  testID: string
  black?: boolean
  busy?: boolean
  disabled?: boolean
}) {
  if (!black)
    return (
      <View>
        <Pill size="lg" label={label} testID={testID} onPress={onPress} busy={busy} disabled={disabled} />
      </View>
    )
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({pressed}) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        paddingVertical: 12,
        borderRadius: hub.radius.pill,
        backgroundColor: c.ink,
        opacity: pressed ? 0.88 : 1,
      })}>
      <Svg width={15} height={18} viewBox="0 0 17 20" fill={c.white} style={{marginRight: 8}}>
        <Path d="M14.1 10.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2.1-.9-3.4-.9C3.5 4.8 1.9 5.8 1 7.4c-1.9 3.2-.5 8 1.3 10.6.9 1.3 1.9 2.7 3.3 2.7 1.3-.1 1.8-.9 3.4-.9s2 .9 3.4.8c1.4 0 2.3-1.3 3.2-2.6 1-1.5 1.4-2.9 1.4-3-.1 0-2.9-1.1-2.9-4.4zM11.5 3c.7-.9 1.2-2 1.1-3.2-1 0-2.3.7-3 1.6-.7.8-1.3 2-1.1 3.1 1.1.1 2.3-.6 3-1.5z" />
      </Svg>
      <Text style={{fontSize: 15, lineHeight: 20, fontWeight: "500", color: c.white}}>{label}</Text>
    </Pressable>
  )
}
