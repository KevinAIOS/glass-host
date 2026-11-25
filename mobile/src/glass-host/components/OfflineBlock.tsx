import React, {useRef, useState} from "react"
import {Text, View} from "react-native"
import {Card, TextLink} from "./primitives"
import {hub, hubType} from "../theme"
import type {ApiError} from "../data/api"
import {requestError} from "../data/request-error"

const c = hub.color

export function EmptyIntro() {
  return (
    <View style={{paddingHorizontal: 4}}>
      <Text style={{fontSize: 17, fontWeight: "600", letterSpacing: -0.25, color: c.ink, paddingBottom: 8}}>还没有 Experience 住进来</Text>
      <Text style={{fontSize: 13, lineHeight: 22, color: c.sec, paddingBottom: 12}}>
        Experience 是会在你需要的时候自己出现的软件。看到外语就翻译，会议结束就写好纪要——你不用打开它们。
      </Text>
    </View>
  )
}

/** The existing retry notice also shows the request's progress. */
export function OfflineBlock({onRetry, loading = false, empty, inline, error}: {
  onRetry(): Promise<void>
  loading?: boolean
  empty?: boolean
  inline?: boolean
  error?: ApiError
}) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    if (pending.current || loading) return
    pending.current = true
    setBusy(true)
    try {
      await onRetry()
    } catch {
      // The query owns the error notice; always restore the retry control.
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const waiting = loading || busy
  return (
    <View style={{paddingTop: inline ? 12 : 26, paddingHorizontal: 4}}>
      {empty && !inline && <EmptyIntro />}
      <Card radius={hub.radius.tile} style={{padding: 16, flexDirection: "row", alignItems: "center", gap: 12}}>
        <View style={{flex: 1}}>
          <Text style={[hubType.row, {fontWeight: "600", color: c.ink}]}>{error ? requestError(error).title : "连不上网"}</Text>
          <Text style={[hubType.meta, {color: c.weak, marginTop: 3}]}>
            {error ? `${requestError(error).body} ` : ""}
            {empty ? "推荐的 Experience 暂时出不来。" : "已安装资料保留在手机上，运行状态待同步。"}
          </Text>
        </View>
        <TextLink label={waiting ? "正在重试…" : "重试"} disabled={waiting} onPress={() => void retry()} testID="retry" />
      </Card>
    </View>
  )
}
