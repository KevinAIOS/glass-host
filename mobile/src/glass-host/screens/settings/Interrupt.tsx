import {requestError} from "../../data/request-error"
import React, {useState} from "react"
import {Text, View} from "react-native"
import {Card, EmptyState, FadeIn, HubSwitch, ListRow, NavBack, Note, Page, SectionLabel} from "../../components/primitives"
import {ago} from "../../data/format"
import {useDevices} from "../../data/device"
import {useQuery} from "../../data/store"
import type {Allow, HeldOutput, Leaf, Rule, UserSettings} from "../../data/types"
import {hub, hubType, numeric} from "../../theme"
import {useHub} from "../context"
import type {HubRoute} from "../routes"

const c = hub.color

/** What a rule lets through, in the design's words. */
export const allowLabel: Record<Allow, string> = {
  display_only: "不出声，只在眼镜上显示",
  none: "什么都不打断",
  allow_list_only: "只有你标成紧急的",
  all: "什么都可以打断",
}
type Expr = Rule["when"]
/** The first time.local between-leaf in a condition, e.g. ["22:00", "07:00"]. */
function timeRange(expr: Expr): [string, string] | undefined {
  if ("all" in expr) return expr.all.map(timeRange).find(Boolean)
  if ("any" in expr) return expr.any.map(timeRange).find(Boolean)
  if ("not" in expr) return undefined
  const leaf = expr as Leaf
  if (leaf.signal === "time.local" && leaf.op === "between" && Array.isArray(leaf.value) && leaf.value.length === 2)
    return [String(leaf.value[0]), String(leaf.value[1])]
  return undefined
}
const hm = (t: string) => t.replace(/^0(\d)/, "$1")
/** 开会的时候 / 夜里 22:00 – 7:00 */
export function ruleTitle(rule: Rule) {
  const range = timeRange(rule.when)
  return range ? `${rule.name} ${hm(range[0])} – ${hm(range[1])}` : rule.name
}
/** The whole settings object with one rule switched (PUT /settings/interrupt takes the whole thing). */
export function withRuleEnabled(settings: UserSettings, ruleId: string, enabled: boolean): UserSettings {
  return {...settings, rules: settings.rules.map((r) => (r.rule_id === ruleId ? {...r, enabled} : r))}
}

/** 被挡下的原因，用用户看得懂的话说。 */
export const heldReason: Record<HeldOutput["reason"], string> = {
  user_rule: "按你的规则",
  block_list: "你把它静音了",
  realtime_in_front: "当时有实时 Experience 在说话",
  someone_else_speaking: "当时别人正在说话",
  glasses_disconnected: "眼镜没连上",
  voice_delivered: "已经用语音说过了",
  no_display: "眼镜没有屏幕，先替你存着",
}
/** 只显示了 / 完全没出声。 */
export const heldOutcome = (h: HeldOutput) => (h.outcome === "display_only" ? "只在眼镜上显示了" : "没有打扰你")

/** P1InterruptRules · 什么时候可以打断你. The rules are fixed; each one only has its switch. */
export function Interrupt({route}: {route: HubRoute}) {
  void route
  const h = useHub()
  const {active} = useDevices()
  const q = useQuery("interrupt-settings", (s) => s.api.interruptSettings())
  const [pending, setPending] = useState<UserSettings | null>(null)
  const settings = pending ?? q.data
  const toggle = async (rule: Rule, enabled: boolean) => {
    if (!settings) return
    const next = withRuleEnabled(settings, rule.rule_id, enabled)
    setPending(next)
    await h.act(() => h.source().api.saveInterruptSettings(next))
    await q.reload()
    setPending(null)
  }
  return (
    <View style={{flex: 1}}>
      <NavBack label={active?.name ?? "眼镜"} onPress={h.nav.back} />
      <Page>
        <View style={{paddingTop: 8, paddingBottom: 20}}>
          <Text accessibilityRole="header" style={{fontSize: 28, fontWeight: "600", letterSpacing: -0.84, lineHeight: 32, color: c.ink}}>
            什么时候可以打断你
          </Text>
          {settings && (
            <Text style={[hubType.meta, numeric, {marginTop: 6, color: c.weak}]}>眼镜上的提醒 · {settings.rules.length} 条规则</Text>
          )}
        </View>
        {q.error && !settings ? (
          <EmptyState title={requestError(q.error!).title} body={requestError(q.error!).body} action="重试" onAction={() => void q.reload()} />
        ) : settings ? (
          <FadeIn>
            <Card radius={hub.radius.tile}>
              {settings.rules.map((rule, i) => (
                <ListRow
                  key={rule.rule_id}
                  testID={`rule-${rule.rule_id}`}
                  title={ruleTitle(rule)}
                  titleStyle={numeric}
                  meta={allowLabel[rule.allow]}
                  pad={[12, 14]}
                  last={i === settings.rules.length - 1}
                  right={
                    <HubSwitch
                      testID={`rule-switch-${rule.rule_id}`}
                      label={ruleTitle(rule)}
                      value={rule.enabled}
                      onChange={(v) => void toggle(rule, v)}
                    />
                  }
                />
              ))}
            </Card>
            <Note style={{marginTop: 18, paddingHorizontal: 4}}>
              所有 Experience 的提醒都要先过这几条。它们自己的提醒策略管「什么时候想说」，这里管「你什么时候愿意听」。
            </Note>
            <Held hub={h} />
          </FadeIn>
        ) : null}
      </Page>
    </View>
  )
}

/**
 * 刚才没打扰你的：闸门挡下来的提醒不会凭空消失，留在这里可以回看。
 * 设计稿没画这一块（打断规则契约第三节要求有），先放在规则下面。
 */
function Held({hub: h}: {hub: ReturnType<typeof useHub>}) {
  const held = useQuery("interrupt-held", (s) => s.api.held())
  const items = held.data ?? []
  if (!items.length) return null
  const mute = async (item: HeldOutput) => {
    const choice = await h.overlay.alert({
      title: `${h.source().extras.experienceName(item.experience)}以后还要提醒你吗？`,
      message: "静音之后，它的提醒都不会再出现。",
      actions: [
        {label: "取消", role: "cancel", value: "cancel"},
        {label: "静音 1 小时", value: "mute_1h"},
        {label: "永远静音", role: "danger", value: "mute_always"},
      ],
    })
    if (!choice || choice === "cancel") return
    await h.act(() =>
      h.source().api.feedback({schema_version: "v1alpha", output_ref: item.output_ref, action: choice as "mute_1h" | "mute_always", at: Date.now()}),
      "danger",
    )
    await held.reload()
  }
  return (
    <View style={{marginTop: 26}}>
      <SectionLabel title="刚才没打扰你的" right={items.length} />
      <Card radius={hub.radius.tile}>
        {items.map((item, i) => (
          <ListRow
            key={item.output_ref}
            testID={`held-${item.output_ref}`}
            title={item.text}
            meta={`${h.source().extras.experienceName(item.experience)} · ${heldOutcome(item)}（${heldReason[item.reason]}）· ${ago(item.at)}`}
            right={null}
            onPress={() => void mute(item)}
            pad={[11, 14]}
            last={i === items.length - 1}
          />
        ))}
      </Card>
      <Note style={{marginTop: 10, paddingHorizontal: 4}}>点一条可以把它静音。</Note>
    </View>
  )
}
