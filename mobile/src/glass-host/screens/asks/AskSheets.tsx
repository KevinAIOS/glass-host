import {captureDisplayContext, confirmDisplayPermission} from "../../data/installed-display"
import React, {useState} from "react"
import {KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View} from "react-native"
import {ExperienceIcon, Pill} from "../../components/primitives"
import {ApiError} from "../../data/api"
import type {Answer, InboxItem} from "../../data/types"
import {hub as tokens, hubType} from "../../theme"
import type {Hub} from "../context"

const c = tokens.color

/** What the user picked in a 需要你 sheet / alert, before it becomes an Answer. */
export type Choice = {confirmed: boolean} | {chosen: string[]} | {text: string} | {granted: boolean; lasts?: "until_uninstall" | "this_time"}

/**
 * Builds the contract Answer (contracts/inbox/v1alpha) for one item and the
 * user's choice. Throws when the choice does not fit the item's kind.
 * Sensory permissions can be granted for the current run or until uninstall.
 * Data shares and ordinary actions last until uninstall; high-risk actions only this time.
 */
export function buildAnswer(item: InboxItem, choice: Choice, at: number = Date.now()): Answer {
  const base = {schema_version: "v1alpha" as const, item_id: item.item_id, kind: item.kind, outcome: "answered" as const, at}
  const wrong = () => new Error(`answer does not fit a ${item.kind} item`)
  switch (item.kind) {
    case "confirm":
      if (!("confirmed" in choice)) throw wrong()
      return {...base, confirmed: choice.confirmed}
    case "choose": {
      if (!("chosen" in choice)) throw wrong()
      const ids = new Set(item.choose.options.map((o) => o.id))
      const chosen = [...new Set(choice.chosen)].filter((id) => ids.has(id))
      if (!chosen.length || (!item.choose.multiple && chosen.length > 1)) throw wrong()
      return {...base, chosen: chosen as [string, ...string[]]}
    }
    case "text": {
      if (!("text" in choice)) throw wrong()
      const max = Math.min(item.text?.max_length ?? 500, 500)
      const text = choice.text.trim().slice(0, max)
      if (!text) throw wrong()
      return {...base, text}
    }
    case "permission":
    case "data_share":
    case "action_approval": {
      if (!("granted" in choice)) throw wrong()
      if (!choice.granted) return {...base, granted: false}
      if (item.kind === "permission") return {...base, granted: true, lasts: choice.lasts ?? "until_uninstall"}
      const once = item.kind === "action_approval" && item.action_approval.risk_level === "high"
      if (choice.lasts && choice.lasts !== (once ? "this_time" : "until_uninstall")) throw wrong()
      return {...base, granted: true, lasts: once ? "this_time" : "until_uninstall"}
    }
  }
}

/** 「只在它工作的时候听，不录音。」 goes into the grey box; the reason stays above it. */
export function splitPermissionDetail(detail?: string): {reason?: string; notes: string[]} {
  const sentences = (detail ?? "").match(/[^。！？]+[。！？]?/g)?.map((s) => s.trim()).filter(Boolean) ?? []
  const isNote = (s: string) => /^只在|不录音|不录像|不保存|不上传/.test(s)
  const reason = sentences.filter((s) => !isNote(s)).join("")
  return {reason: reason || undefined, notes: [...sentences.filter(isNote), "以后随时可以在「它能用的」里收回。"]}
}

/** 「附近吃的」想知道你今天有没有会 → two lines after 想知道, as drawn. */
export const dataShareTitle = (question: string) => question.replace(/(」想知道)(?!\n)/, "$1\n")

/**
 * Opens the right sheet / alert for one 需要你 item and resolves true once the
 * user answered (the caller animates the row away, then invalidates).
 */
export async function openAsk(hub: Hub, itemId: string, options: {signal?: AbortSignal} = {}): Promise<boolean> {
  const source = hub.source()
  const {api, extras} = source
  const current = () => hub.source() === source && !options.signal?.aborted
  const fail = async (error: unknown) => {
    if (!current()) return false
    const title =
      error instanceof ApiError ? (error.code === "offline" ? "连不上网，稍后再试" : error.message) : "没有成功，再试一次"
    await hub.overlay.alert({title, actions: [{label: "好", role: "strong"}], signal: options.signal})
    return false
  }
  let item: InboxItem | undefined
  try {
    item = (await api.inbox()).find((i) => i.item_id === itemId)
  } catch (error) {
    if (!current()) return false
    return fail(error)
  }
  if (!current()) return false
  if (!item || item.state !== "pending" || (item.expires_at !== undefined && item.expires_at <= Date.now()))
    return fail(new ApiError("这个问题已经不需要回答了", "not_found"))
  const found = item
  const name = found.experience_name ?? extras.experienceName(found.experience)

  const post = async (choice: Choice): Promise<boolean> => {
    if (!current()) return false
    try {
      const context = captureDisplayContext()
      const result = await api.answer(found.item_id, buildAnswer(found, choice))
      if (!result.ok) return fail(new ApiError("error" in result ? result.error.message : "没有成功，再试一次", "server"))
      if (found.kind === "permission" && "granted" in choice)
        confirmDisplayPermission(context, found.experience, found.permission.permission, choice.granted ? (choice.lasts === "this_time" ? "this_time" : "allowed") : "not_allowed")
      return true
    } catch (error) {
      return fail(error)
    }
  }

  // Centered alerts: 要一条数据 (EXAskData), and a permission asked by an Experience
  // that is working right now (P0ExpFirstPerm · Experience 第一次用到时要权限).
  const centeredGrant = found.kind === "data_share" ||
    (found.kind === "permission" && (found.urgent || (await isRunning(hub, found.experience))))
  if (!current()) return false
  if (centeredGrant && (found.kind === "permission" || found.kind === "data_share")) {
    const share = found.kind === "data_share"
    const weak = share ? `这条信息来自「${extras.experienceName(found.data_share.from_experience)}」` : "只在它工作的时候用"
    const detail = share ? found.detail : splitPermissionDetail(found.detail).reason
    const value = await hub.overlay.alert({
      signal: options.signal,
      title: share ? dataShareTitle(found.question) : found.question,
      message: (
        <>
          {detail ? `${detail}\n` : ""}
          <Text style={{color: c.weak}}>{weak}</Text>
        </>
      ),
      actions: [
        {label: "不行", role: "cancel", value: "no"},
        ...(!share ? [{label: "只在这次", role: "primary" as const, value: "once"}] : []),
        {label: "可以", role: "primary", value: "yes"},
      ],
    })
    const once = !share && value === "once"
    if (value !== "yes" && value !== "no" && !once) return false
    return post({granted: value !== "no", ...(once ? {lasts: "this_time"} : {})})
  }

  return new Promise<boolean>((resolve) => {
    let settled = false
    let answered = false
    const settle = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const close = hub.overlay.sheet(
      (close) => (
        <AskSheet
          item={found}
          name={name}
          onAnswer={async (choice) => {
            const ok = await post(choice)
            answered = ok
            close()
            return ok
          }}
        />
      ),
      () => {
        options.signal?.removeEventListener("abort", close)
        settle(answered)
      },
      found.urgent ? "center" : "bottom",
    )
    options.signal?.addEventListener("abort", close, {once: true})
    if (options.signal?.aborted) close()
  })
}

async function isRunning(hub: Hub, slug: string) {
  try {
    return (await hub.source().api.home()).happening.some((r) => r.slug === slug)
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ sheet
function AskSheet({item, name, onAnswer}: {item: InboxItem; name: string; onAnswer(choice: Choice): Promise<boolean>}) {
  const [busy, setBusy] = useState<string | null>(null)
  const answer = (key: string, choice: Choice) => {
    if (busy) return
    setBusy(key)
    void onAnswer(choice).then((ok) => {
      if (!ok) setBusy(null)
    })
  }
  const label =
    item.kind === "permission" ? `${name} · 授权请求` : item.kind === "action_approval" ? `${name} · 要你确认` : name
  const perm = item.kind === "permission" ? splitPermissionDetail(item.detail) : undefined
  const no = (choice: Choice) => ({label: "不行", onPress: () => answer("no", choice)})
  const yes = (choice: Choice) => ({label: "可以", onPress: () => answer("yes", choice)})
  return (
    <View testID={`ask-sheet-${item.kind}`}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 10}}>
        <ExperienceIcon name={name} slug={item.experience} size={26} />
        <Text style={{fontSize: 13, color: c.weak}}>{label}</Text>
      </View>
      <Text accessibilityRole="header" style={[hubType.sheetTitle, {marginTop: 14, color: c.ink}]}>
        {item.question}
      </Text>
      {item.kind === "confirm" && (
        <TwoPills
          busy={busy}
          left={{label: item.confirm.secondary_label, onPress: () => answer("no", {confirmed: false})}}
          right={{label: item.confirm.primary_label, onPress: () => answer("yes", {confirmed: true})}}
        />
      )}
      {item.kind === "choose" && <ChooseBody item={item} busy={busy} answer={answer} />}
      {item.kind === "text" && <TextBody item={item} busy={busy} answer={answer} />}
      {item.kind === "permission" && (
        <>
          {!!perm?.reason && <Detail>{perm.reason}</Detail>}
          <InfoBox lines={perm?.notes ?? []} />
          <TwoPills top={20} busy={busy} left={no({granted: false})} right={yes({granted: true})} />
          <View style={{marginTop: 10}}>
            <Pill size="lg" variant="fill" label="只在这次" testID="ask-once" busy={busy === "once"}
              disabled={!!busy && busy !== "once"} onPress={() => answer("once", {granted: true, lasts: "this_time"})} />
            <Text style={{marginTop: 8, fontSize: 12, lineHeight: 20, color: c.weak}}>这次工作结束或重新连接后收回</Text>
          </View>
        </>
      )}
      {item.kind === "action_approval" && (
        <>
          <InfoBox lines={[item.action_approval.action_summary]} />
          {!!item.detail && <Detail>{item.detail}</Detail>}
          {item.action_approval.risk_level === "high" && (
            <Text style={{marginTop: 8, fontSize: 12, lineHeight: 20, color: c.weak}}>这一类每次都会问你</Text>
          )}
          <TwoPills top={20} busy={busy} left={no({granted: false})} right={yes({granted: true})} />
        </>
      )}
    </View>
  )
}

type BodyProps<K extends InboxItem["kind"]> = {
  item: Extract<InboxItem, {kind: K}>
  busy: string | null
  answer(key: string, choice: Choice): void
}

/** Two equal pills: grey 退路 on the left, solid 赭色 on the right. */
function TwoPills({
  busy,
  left,
  right,
  top = 22,
}: {
  busy: string | null
  left: {label: string; onPress(): void}
  right: {label: string; onPress(): void}
  top?: number
}) {
  return (
    <View style={{marginTop: top, flexDirection: "row", gap: 10}}>
      <View style={{flex: 1}}>
        <Pill size="lg" variant="fill" label={left.label} testID="ask-no" busy={busy === "no"} disabled={!!busy && busy !== "no"} onPress={left.onPress} />
      </View>
      <View style={{flex: 1}}>
        <Pill size="lg" label={right.label} testID="ask-yes" busy={busy === "yes"} disabled={!!busy && busy !== "yes"} onPress={right.onPress} />
      </View>
    </View>
  )
}

function Detail({children}: {children: string}) {
  return <Text style={{marginTop: 8, fontSize: 14, lineHeight: 24, color: c.sec}}>{children}</Text>
}
function InfoBox({lines}: {lines: string[]}) {
  return (
    <View style={{marginTop: 12, paddingVertical: 11, paddingHorizontal: 13, borderRadius: tokens.radius.field, backgroundColor: c.bg}}>
      <Text style={{fontSize: 12, lineHeight: 20, color: c.sec}}>{lines.join("\n")}</Text>
    </View>
  )
}

/** 选择 · not drawn: the same sheet, options as grey pills in a wrap. */
function ChooseBody({item, busy, answer}: BodyProps<"choose">) {
  const multiple = !!item.choose.multiple
  const [picked, setPicked] = useState<string[]>([])
  return (
    <>
      {!!item.detail && <Detail>{item.detail}</Detail>}
      <View style={{marginTop: 20, flexDirection: "row", flexWrap: "wrap", gap: 10}}>
        {item.choose.options.map((o) => {
          if (!multiple)
            return (
              <Pill
                key={o.id}
                size="lg"
                variant="fill"
                label={o.label}
                testID={`ask-option-${o.id}`}
                busy={busy === o.id}
                disabled={!!busy && busy !== o.id}
                onPress={() => answer(o.id, {chosen: [o.id]})}
              />
            )
          const on = picked.includes(o.id)
          return (
            <Pressable
              key={o.id}
              testID={`ask-option-${o.id}`}
              accessibilityRole="checkbox"
              accessibilityState={{checked: on}}
              disabled={!!busy}
              onPress={() => setPicked((p) => (on ? p.filter((x) => x !== o.id) : [...p, o.id]))}
              style={{paddingVertical: 12, paddingHorizontal: 24, borderRadius: tokens.radius.pill, backgroundColor: on ? c.ink : c.fill}}>
              <Text style={[hubType.button, {color: on ? c.white : c.ink}]}>{o.label}</Text>
            </Pressable>
          )
        })}
      </View>
      {multiple && (
        <View style={{marginTop: 18, flexDirection: "row", justifyContent: "flex-end"}}>
          <Pill size="lg" label="好了" testID="ask-done" busy={busy === "done"} disabled={!picked.length} onPress={() => answer("done", {chosen: picked})} />
        </View>
      )}
    </>
  )
}

/** 写一句 · EXAskInput. The keyboard pushes the sheet up (KeyboardAvoidingView). */
function TextBody({item, busy, answer}: BodyProps<"text">) {
  const [text, setText] = useState("")
  const max = Math.min(item.text?.max_length ?? 500, 500)
  const submit = () => {
    if (text.trim()) answer("done", {text})
  }
  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}>
      {!!item.detail && <Detail>{item.detail}</Detail>}
      <TextInput
        testID="ask-input"
        value={text}
        onChangeText={setText}
        autoFocus
        maxLength={max}
        placeholder={item.text?.placeholder ?? "写点什么…"}
        placeholderTextColor={c.placeholder}
        selectionColor={c.accent}
        cursorColor={c.accent}
        accessibilityLabel={item.question}
        returnKeyType="done"
        onSubmitEditing={submit}
        editable={!busy}
        style={{
          marginTop: 16,
          paddingVertical: 13,
          paddingHorizontal: 15,
          borderRadius: tokens.radius.field,
          backgroundColor: c.bg,
          fontSize: 15,
          lineHeight: 20,
          color: c.ink,
        }}
      />
      <View style={{marginTop: 18, flexDirection: "row", justifyContent: "flex-end"}}>
        <Pill size="lg" label="好了" testID="ask-done" busy={busy === "done"} disabled={!text.trim()} onPress={submit} />
      </View>
    </KeyboardAvoidingView>
  )
}
