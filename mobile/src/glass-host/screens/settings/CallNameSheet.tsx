import React, {useState} from "react"
import {KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View} from "react-native"
import {Spinner} from "../../components/primitives"
import {ApiError} from "../../data/api"
import {rememberCallName} from "../../data/account"
import {CALL_NAME_MAX, callNameAcceptable, cleanCallName} from "../../data/call-name"
import {invalidate} from "../../data/store"
import {hub, hubType} from "../../theme"
import type {Hub} from "../context"

const c = hub.color

/**
 * 怎么称呼你？ · 底部弹卡 (the look of 问你一句 · 要你写).
 *
 * Opened only from the 账号 page's top row. No 取消: swipe down or tap the
 * scrim. 保存 is grey until there is something to save.
 */
export function openCallNameSheet(h: Hub, current: string | null) {
  h.overlay.sheet((close) => <CallNameSheet hub={h} current={current} close={close} />)
}

function CallNameSheet({hub: h, current, close}: {hub: Hub; current: string | null; close(): void}) {
  const [text, setText] = useState(current ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const ready = callNameAcceptable(text) && !busy
  const save = async () => {
    if (!ready) return
    const name = cleanCallName(text)
    if (name === current) return close()
    setBusy(true)
    setError("")
    try {
      const result = await h.source().api.setCallName(name)
      if (!result.ok) {
        setError(result.error.message || "没有存上，再试一次")
        return
      }
      rememberCallName(result.call_name)
      invalidate()
      close()
    } catch (e) {
      setError(e instanceof ApiError && e.code === "offline" ? "连不上网，稍后再试" : "没有存上，再试一次")
    } finally {
      setBusy(false)
    }
  }
  return (
    <KeyboardAvoidingView testID="call-name-sheet" behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Text accessibilityRole="header" style={[hubType.sheetTitle, {color: c.ink}]}>
        怎么称呼你？
      </Text>
      <Text style={{marginTop: 6, fontSize: 13, lineHeight: 21, color: c.sec}}>眼镜和 Experience 跟你说话时，会这样叫你。</Text>
      <TextInput
        testID="call-name-input"
        value={text}
        onChangeText={(value) => {
          setText(value)
          if (error) setError("")
        }}
        autoFocus
        maxLength={CALL_NAME_MAX}
        placeholder="比如：凯文、老陈"
        placeholderTextColor={c.placeholder}
        selectionColor={c.accent}
        cursorColor={c.accent}
        accessibilityLabel="怎么称呼你"
        returnKeyType="done"
        onSubmitEditing={() => void save()}
        editable={!busy}
        style={{
          marginTop: 16,
          paddingVertical: 13,
          paddingHorizontal: 15,
          borderRadius: hub.radius.field,
          backgroundColor: c.bg,
          fontSize: 15,
          lineHeight: 20,
          color: c.ink,
        }}
      />
      {!!error && (
        <Text testID="call-name-error" style={{marginTop: 8, fontSize: 12, lineHeight: 20, color: c.red}}>
          {error}
        </Text>
      )}
      <View style={{marginTop: 18, flexDirection: "row", justifyContent: "flex-end"}}>
        <Pressable
          testID="call-name-save"
          accessibilityRole="button"
          accessibilityLabel="保存"
          accessibilityState={{disabled: !ready, busy}}
          disabled={!ready}
          onPress={() => void save()}
          style={{
            minWidth: busy ? 64 : undefined,
            paddingVertical: 11,
            paddingHorizontal: 24,
            borderRadius: hub.radius.pill,
            backgroundColor: ready || busy ? c.accent : c.fill,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
          }}>
          {busy && <Spinner color={c.white} />}
          <Text style={[hubType.button, {fontWeight: "500", color: ready || busy ? c.white : c.weak}]}>保存</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  )
}
