import React, {useState} from "react"
import {ScrollView, Text, Pressable, View} from "react-native"
import {SafeAreaView} from "react-native-safe-area-context"
import {Check, ShieldCheck} from "lucide-react-native"
import type {DataConsent} from "./data-broker"
import {Action, Body, Footnote, Group, Row, Title, usePalette} from "./ui"
export function DataConsentPanel({request, decide}: {request: DataConsent; decide(scopes: string[] | null): void}) {
  const [selected, setSelected] = useState<string[]>([])
  const p = usePalette()
  return (
    <SafeAreaView style={{position: "absolute", inset: 0, backgroundColor: p.surface}}>
      <ScrollView contentContainerStyle={{padding: 24, paddingBottom: 12}}>
        <ShieldCheck color={p.primary} size={32} strokeWidth={1.6} style={{marginBottom: 20}} />
        <Title>允许使用哪些资料？</Title>
        <Body>{request.need.purpose}</Body>
        <View style={{height: 24}} />
        <Group>
          <Row title="接收应用" subtitle={request.identity.app} />
          <Row title="申请的资料" subtitle={request.need.need} />
          <Row title="资料整理服务" subtitle={request.destination} />
        </Group>
        <Footnote>仅本次请求和来源核对有效。关闭应用、退出账号或撤销后停止访问。</Footnote>
        {!request.scopes.length && <Body>没有可授权的资料范围。</Body>}
        <Group>
          {request.scopes.map((scope) => {
            const checked = selected.includes(scope.id)
            return (
              <Pressable
                key={scope.id}
                accessibilityRole="checkbox"
                accessibilityLabel={scope.label}
                accessibilityState={{checked}}
                onPress={() =>
                  setSelected((current) => (checked ? current.filter((id) => id !== scope.id) : [...current, scope.id]))
                }
                style={{
                  minHeight: 72,
                  padding: 16,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 14,
                  borderBottomWidth: 0.5,
                  borderBottomColor: p.line,
                }}>
                <View
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 7,
                    borderWidth: checked ? 0 : 1.5,
                    borderColor: p.muted,
                    backgroundColor: checked ? p.primary : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}>
                  {checked && <Check size={17} color={p.onPrimary} />}
                </View>
                <View style={{flex: 1, gap: 4}}>
                  <Text style={{color: p.ink, fontSize: 16, lineHeight: 24}}>{scope.label}</Text>
                  <Text style={{color: p.muted, fontSize: 13, lineHeight: 20}}>{scope.description}</Text>
                </View>
              </Pressable>
            )
          })}
        </Group>
      </ScrollView>
      <View style={{paddingHorizontal: 24, paddingBottom: 12}}>
        <Action label="允许所选资料" disabled={!selected.length} onPress={() => decide(selected)} />
        <Action label="暂不允许" secondary onPress={() => decide(null)} />
      </View>
    </SafeAreaView>
  )
}
