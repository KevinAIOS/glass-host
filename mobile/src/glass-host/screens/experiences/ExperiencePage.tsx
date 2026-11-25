import {OfflineBlock} from "../../components/OfflineBlock"
import {requestError} from "../../data/request-error"
import React, {useRef, useState, useSyncExternalStore} from "react"
import {Image, Text, View} from "react-native"
import {
  Card,
  CardButton,
  BreathingDot,
  CheckGlyph,
  DevTag,
  EmptyState,
  ExperienceIcon,
  Gap,
  HubSwitch,
  IconTile,
  ListRow,
  NavBack,
  Page,
  Pill,
  RowHint,
  RowValue,
  SectionLabel,
  Tag,
  glyphFor,
} from "../../components/primitives"
import {ago, formatName} from "../../data/format"
import {useQuery} from "../../data/store"
import {captureDisplayContext, confirmDisplayPermission, confirmDisplayUninstall, useInstalledExperiences} from "../../data/installed-display"
import {useEnabledFeedback} from "../../data/enabled-feedback"
import {useHubSource} from "../../data/source"
import {useDevices} from "../../data/device"
import {latestFrame, subscribeLatestFrames} from "../../activity-frames"
import {activitySlug, packagedActivity, type PackagedActivityView} from "../../assistant-experience"
import type {ActivityView, RuntimeEvent} from "../../../../../aios/packages/runtime-client/src/index"
import type {ExperienceDetail, ExperienceRow, OutputFallbackChoice, PermissionRow} from "../../data/types"
import {hub, hubType, numeric} from "../../theme"
import {useHub, type Hub} from "../context"
import type {HubRoute} from "../routes"
import {iconUrlOf} from "../market/Market"
import {Gone, isGranted, permissionStatus, shortPermissionName, useExperienceDetail} from "./Permissions"
import {NowText, ToolTimeline, usePackagedActivity, useWorkbenchState, workbench} from "./ActivityNow"
import {useStartError} from "./RealtimeRunner"

const c = hub.color
const backLabels: Partial<Record<HubRoute["name"], string>> = {
  "my-experiences": "我的",
  home: "现在",
  assets: "Assets",
  reader: "返回",
  "market-experience": "返回",
  developer: "返回",
}

/**
 * 「没有摄像头，它看不见你在做什么」: the notice title after the user said no to a
 * permission the Experience needs. The purpose line tells what it wanted to do.
 */
export function deniedTitle(p: Pick<PermissionRow, "name" | "purpose">) {
  const short = shortPermissionName(p.name)
  const purpose = p.purpose
  if (purpose.startsWith("看")) return `没有${short}，它看不见${purpose.slice(1)}`
  if (purpose.startsWith("听见")) return `没有${short}，它听不见${purpose.slice(2)}`
  if (purpose.startsWith("听")) return `没有${short}，它听不见${purpose.slice(1)}`
  return `没有${short}，它没法${purpose}`
}

/**
 * The permission this Experience is waiting for, when it needs one. The phone contract only says
 * `needs: "permission"` on a My Experiences row; realtime rows and the detail do not carry it yet,
 * so a status line that says 在等… also counts (contract gap, see report).
 */
export function waitingPermission(detail: ExperienceDetail, needs?: string) {
  const waiting = needs === "permission" || !!detail.status_line?.includes("在等")
  if (!waiting) return undefined
  return detail.permissions.find((p) => p.state === "not_allowed") ?? detail.permissions.find((p) => p.state === "never_requested")
}

/** Experience 自己的页：头部、说明、提醒策略、产出、权限、卸载。空的栏目不出现。 */
export function ExperiencePage({route}: {route: HubRoute}) {
  const slug = route.name === "experience" ? route.slug : ""
  const h = useHub()
  const detail = useExperienceDetail(slug)
  const mine = useInstalledExperiences()
  const stack = h.nav.state.stacks[h.nav.state.tab]
  const prev = stack[stack.length - 2]
  const back = (prev && backLabels[prev.name]) ?? "我的"
  const d = detail.data
  if (detail.error?.code === "not_found") return <Gone label={back} onBack={h.nav.back} />
  const row = d && [...(mine.data?.realtime ?? []), ...(mine.data?.guardian ?? [])].find((r) => r.slug === slug)
  return (
    <View style={{flex: 1}}>
      <NavBack label={back} onPress={h.nav.back} />
      <Page testID="experience" contentContainerStyle={{paddingTop: 6}}>
        {detail.error && !d ? (
          <EmptyState title={requestError(detail.error!).title} body={requestError(detail.error!).body} action="重试" onAction={() => void detail.reload()} />
        ) : d ? (
          <>
            {detail.error && <OfflineBlock inline error={detail.error} onRetry={detail.reload} loading={detail.loading} />}
            <Body hub={h} d={d} cached={detail.cached} toggleRows={mine.cached ? undefined : [...(mine.data?.realtime ?? []), ...(mine.data?.guardian ?? [])]} needs={row?.needs} iconUrl={iconUrlOf(row?.icon_url)} reload={detail.reload} runView={!detail.cached && prev?.name === "home" && d.mode === "realtime"} />
          </>
        ) : null}
      </Page>
    </View>
  )
}

/** Same words as the system question in 需要你. */
const fallbackLabels: Record<OutputFallbackChoice, string> = {voice: "念给我听", phone_notification: "发到手机", hold: "先存着，回头再看"}

function Body({hub: h, d, cached, toggleRows, needs, iconUrl, reload, runView}: {hub: Hub; d: ExperienceDetail; cached: boolean; toggleRows?: ExperienceRow[]; needs?: string; iconUrl?: string; reload(): Promise<void>; runView: boolean}) {
  const api = () => h.source().api
  // Older servers return output declarations in detail.outputs. Only the
  // existing Assets endpoint identifies saved, readable outputs for this user.
  const outputQuery = useQuery(cached ? null : `assets:experience:${d.slug}`, (s) => s.api.assets({experience: d.slug}))
  const outputs = outputQuery.data?.items ?? []
  const feedback = useEnabledFeedback([...(toggleRows ?? []).filter(row => row.slug !== d.slug), d], cached)
  const [grantBusy, setGrantBusy] = useState(false)
  const grantInFlight = useRef(false)
  const grantPermission = async (permission: PermissionRow) => {
    // A second tap can arrive before React renders the busy state.
    if (grantInFlight.current) return
    grantInFlight.current = true
    setGrantBusy(true)
    const context = captureDisplayContext()
    try {
      if (await h.act((ok) => api().setPermission(d.slug, permission.permission, "while_running", ok), "primary"))
        confirmDisplayPermission(context, d.slug, permission.permission, "while_running")
    } finally {
      grantInFlight.current = false
      setGrantBusy(false)
    }
  }
  const on = feedback.on(d)
  const toggle = (value: boolean) => {
    const source = h.source()
    feedback.run({slug: d.slug, realtime: d.mode === "realtime", values: {[d.slug]: value},
      action: (isCurrent, slug, enabled) => h.act(confirmed => {
        if (!isCurrent()) throw new Error("Experience display scope changed")
        return source.api.setEnabled(slug, enabled, confirmed)
      }, enabled ? "primary" : "strong")})
  }
  const uninstall = async () => {
    const context = captureDisplayContext()
    if (await h.act((confirmed) => api().uninstall(d.slug, confirmed), "danger")) {
      confirmDisplayUninstall(context, d.slug)
      h.nav.back()
    }
  }
  const live = usePackagedActivity(d.slug)
  const waiting = cached ? undefined : waitingPermission(d, needs)
  const allowed = d.permissions.filter(isGranted).length
  const fresh = !outputs.length && !d.permissions.some((p) => p.last_used_at)
  const openPermission = (p: PermissionRow) => h.nav.push({name: "permission", slug: d.slug, permission: p.permission})

  const sections: React.ReactNode[] = []
  if (!cached && live?.steps.length) sections.push(<ToolTimeline key="tools" steps={live.steps} />)
  if (d.mode === "guardian" && d.wakes_when?.length)
    sections.push(
      <View key="wakes">
        <SectionLabel title="叫醒条件" />
        {d.wakes_when.map((t, i) => (
          <ListRow key={t} title={t} pad={[10, 2]} right={null} last={i === d.wakes_when!.length - 1} />
        ))}
      </View>,
    )
  if (d.reminders.length)
    sections.push(
      <View key="reminders">
        <SectionLabel title="提醒策略" right={d.reminders.length} />
        {d.reminders.map((t, i) => (
          <ListRow key={t} title={t} pad={[10, 2]} right={null} last={i === d.reminders.length - 1} />
        ))}
      </View>,
    )
  if (d.when_no_display)
    sections.push(
      <View key="no-display">
        <SectionLabel title="没有屏幕时" />
        <Text style={{paddingHorizontal: 2, paddingBottom: 6, fontSize: 12, lineHeight: 19, color: c.weak}}>
          {d.when_no_display.choice ? "它要给你看的内容，在没有屏幕的眼镜上这样给你。" : "还没选。第一次用到时会在「需要你」里问你。"}
        </Text>
        {d.when_no_display.options.map((option, i, list) => (
          <ListRow
            key={option}
            testID={`no-display-${option}`}
            title={fallbackLabels[option]}
            pad={[11, 2]}
            last={i === list.length - 1}
            right={d.when_no_display?.choice === option ? <CheckGlyph color={c.accent} size={14} /> : null}
            onPress={cached ? undefined : async () => {
              if (d.when_no_display?.choice === option) return
              if (await h.act(() => api().setOutputFallback(d.slug, option))) await reload()
            }}
          />
        ))}
      </View>,
    )
  if (!cached)
    sections.push(
      <View key="outputs">
        <SectionLabel title="产出" />
        {outputQuery.error && (
          <View testID="experience-outputs-error" style={{paddingHorizontal: 2}}>
            <Text style={[hubType.row, {color: c.ink}]}>{requestError(outputQuery.error).title}</Text>
            <Text style={[hubType.note, {color: c.weak, marginTop: 4}]}>{requestError(outputQuery.error).body}</Text>
            <Pill label="重试" variant="outline" testID="retry-experience-outputs" busy={outputQuery.loading} onPress={() => void outputQuery.reload()} />
          </View>
        )}
        {!outputQuery.data && !outputQuery.error && (
          <Text testID="experience-outputs-loading" style={[hubType.note, {color: c.weak, paddingHorizontal: 2}]}>正在读取产出…</Text>
        )}
        {outputQuery.data && !outputQuery.error && !outputs.length && (
          <Text testID="experience-outputs-empty" style={[hubType.note, {color: c.weak, paddingHorizontal: 2}]}>还没有保存的产出。</Text>
        )}
        {outputs.map((o, i) => (
          <ListRow
            key={o.output_id}
            testID={`output-${o.output_id}`}
            title={o.title}
            meta={`${formatName[o.format]} · ${o.summary ?? ago(o.created_at)}`}
            left={<IconTile glyph={glyphFor("format", formatName[o.format])} size={38} />}
            pad={[10, 2]}
            last={i === outputs.length - 1}
            onPress={() => h.nav.push({name: "reader", outputId: o.output_id, from: d.name})}
          />
        ))}
      </View>,
    )
  if (d.permissions.length)
    sections.push(
      <View key="permissions">
        <SectionLabel title="权限" />
        {!fresh ? (
          <ListRow
            testID="perm-row"
            title="它能用的"
            pad={[11, 2]}
            last
            right={<RowValue>{`${allowed} 项`}</RowValue>}
            onPress={() => h.nav.push({name: "permissions", slug: d.slug})}
          />
        ) : (
          // Just installed, nothing made or used yet: the permissions are the story, so they are listed here.
          d.permissions
            .filter((p) => p.state !== "never_requested" || p === waiting)
            .map((p, i, list) => (
              <ListRow
                key={p.permission}
                testID={`perm-${p.permission}`}
                title={p.name}
                meta={p.purpose}
                pad={[11, 2]}
                last={i === list.length - 1}
                right={<RowHint>{permissionStatus[p.state]}</RowHint>}
                onPress={() => openPermission(p)}
              />
            ))
        )}
        {d.shares_with_developer && (
          <Text style={{paddingTop: 10, paddingHorizontal: 2, fontSize: 12, lineHeight: 20, color: c.weak}}>
            它会把看到的发到 {d.developer.name} 的服务器上处理。
          </Text>
        )}
      </View>,
    )

  if (runView) return <RunningBody hub={h} d={d} needs={needs} live={live} />
  return (
    <>
      <View style={{flexDirection: "row", alignItems: "flex-start", gap: 14}}>
        <ExperienceIcon name={d.name} slug={d.slug} size={60} iconUrl={iconUrl} />
        <View style={{flex: 1, minWidth: 0}}>
          <Text accessibilityRole="header" style={[hubType.expTitle, {color: c.ink}]}>
            {d.name}
          </Text>
          <Text style={[{marginTop: 4, fontSize: 13, lineHeight: 18, color: c.weak}, numeric]}>{cached ? "已安装 · 运行状态待同步" : d.status_line}</Text>
          {cached && <Text style={{fontSize: 12, color: c.weak, marginTop: 4}}>权限为上次确认记录，当前是否生效待同步。</Text>}
          <View style={{marginTop: 10, flexDirection: "row", flexWrap: "wrap", gap: 6}}>
            <Tag label={d.mode === "realtime" ? "实时" : "守候"} />
            {(d.categories ?? []).map((t) => (
              <Tag key={t} label={t} />
            ))}
            <DevTag
              name={d.developer.name}
              onPress={() => h.nav.push({name: "developer", developerId: d.developer.developer_id})}
            />
          </View>
        </View>
        {!cached && <HubSwitch testID="exp-switch" label={on ? `关掉${d.name}` : `打开${d.name}`} value={on} onChange={toggle} />}
      </View>
      <Gap h={20} />
      {waiting && (
        <>
          <Card radius={hub.radius.tile} style={{paddingVertical: 15, paddingHorizontal: 16}}>
            <Text style={{fontSize: 15, lineHeight: 21, fontWeight: "600", letterSpacing: -0.15, color: c.ink}}>
              {deniedTitle(waiting)}
            </Text>
            <Text style={{marginTop: 5, fontSize: 13, lineHeight: 21.5, color: c.sec}}>
              你刚才选了不行。它不会再弹窗问你，想好了在这里给就行。
            </Text>
            <View style={{marginTop: 13, flexDirection: "row"}}>
              <Pill
                testID="grant-permission"
                label={`给它${shortPermissionName(waiting.name)}`}
                busy={grantBusy}
                onPress={() => void grantPermission(waiting)}
              />
            </View>
          </Card>
          <Gap h={22} />
        </>
      )}
      <Text style={[hubType.body, {color: c.ink}]}>{d.description}</Text>
      <Gap h={26} />
      {sections.map((s, i) => (
        <React.Fragment key={i}>
          {i > 0 && <Gap h={24} />}
          {s}
        </React.Fragment>
      ))}
      <Gap h={26} />
      {!cached && <CardButton label={`卸载${d.name}`} danger testID="uninstall" onPress={() => void uninstall()} />}
    </>
  )
}

type RunRecord = {visual: number; audio: number; failure: string | null}
const modelFailure: Record<string, string> = {
  PROVIDER_TRANSPORT_FAILED: "模型服务调用失败，暂时没有回答",
  PROVIDER_REQUEST_FAILED: "模型服务调用失败，暂时没有回答",
  MODEL_TIMEOUT: "模型没有及时回答",
  DEADLINE_EXCEEDED: "模型没有及时回答",
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {}
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
/** Only this Activity's public model terminals. Never infer identity from a same-session Run. */
function lastModelFailure(events: RuntimeEvent[], activity: ActivityView): string | null {
  const terminal = events.filter(event => {
    if (event.visibility !== "public" || event.session_id !== activity.session_id ||
      !["model.completed", "model.failed", "model.cancelled", "model.incomplete"].includes(event.event_type)) return false
    const ids = [event.activity_id, event.public_payload?.activity_id, event.correlation_id].filter(id => id !== undefined && id !== null && id !== "")
    return ids.length > 0 && ids.every(id => id === activity.activity_id)
  }).sort((a, b) => b.sequence - a.sequence)[0]
  if (terminal?.event_type !== "model.failed" && terminal?.event_type !== "model.incomplete") return null
  const code = terminal.public_payload.failure_code
  return typeof code === "string" && Object.hasOwn(modelFailure, code) ? modelFailure[code] : "模型调用失败，暂时没有回答"
}

/** The home entrance uses the existing page to show this task, not package marketing text. */
function RunningBody({hub: h, d, needs, live}: {hub: Hub; d: ExperienceDetail; needs?: string; live: PackagedActivityView | null}) {
  const state = useWorkbenchState()
  const source = useHubSource()
  const devices = useDevices()
  const startError = useStartError(d.slug)
  const controller = source.fake ? null : workbench()
  const activity = live?.activity
  const online = state?.connection === "online"
  const frame = useSyncExternalStore(subscribeLatestFrames, () => latestFrame(online ? activity?.activity_id : undefined))
  const context = state?.experienceContextVersion
  // Existing Run changes refresh these reads; there is no additional polling timer.
  // A Run is a refresh trigger only, never evidence that it belongs to this Activity.
  const runChanges = (activity && state?.runs[activity.session_id] || []).map(run =>
    `${run.run_id}:${run.status}:${run.model_turns}:${run.tool_calls}:${run.terminal_commits}`).sort().join("|")
  const key = controller && online && activity
    ? `experience-run:${context}:${activity.activity_id}:${activity.session_id}:${activity.source_id}:${runChanges}`
    : null
  const record = useQuery<RunRecord>(key, async currentSource => {
    const current = () => controller?.getSnapshot()
    const isCurrent = () => {
      const snapshot = current()
      const selected = snapshot && packagedActivity(snapshot, d.slug)?.activity
      return currentSource === source && h.source() === source && snapshot?.connection === "online" &&
        snapshot.experienceContextVersion === context && selected?.activity_id === activity?.activity_id &&
        selected?.session_id === activity?.session_id && selected?.source_id === activity?.source_id
    }
    if (!controller || !activity || !isCurrent()) throw new Error("stale runtime view")
    const client = controller.client()
    const [view, events] = await Promise.all([client.activities.get(activity.activity_id), client.sessions.events(activity.session_id)])
    if (!isCurrent() || view.activity_id !== activity.activity_id || view.session_id !== activity.session_id ||
      view.source_id !== activity.source_id || activitySlug(view) !== d.slug) throw new Error("stale runtime view")
    const media = object(view.media)
    const metrics = object(media.metrics)
    const visual = count(metrics.visual_admitted), audio = count(metrics.audio_segments)
    if (media.source_id !== activity.source_id || visual === null || audio === null) throw new Error("runtime record unavailable")
    return {visual, audio, failure: lastModelFailure(events, activity)}
  })
  const said = online && activity ? (state?.outputs[activity.session_id] ?? [])
    .filter(output => output.session_id === activity.session_id && output.activity_id === activity.activity_id &&
      output.text.trim() && !["failed", "cancelled"].includes(output.phase))
    .sort((a, b) => a.sequence - b.sequence) : []
  const task = live?.task ?? state?.experiences.find(p => p.slug === d.slug)?.summary?.trim().slice(0, 120)
  const failure = record.error ? null : record.data?.failure
  const status = !online && !source.fake ? "连不上运行服务，暂时无法确认运行情况"
    : activity ? failure ? "本轮没有生成回答" : (activity.status === "starting" ? "正在开始" : devices.active?.phase !== "connected" ? "等眼镜重新连上" : "任务运行中")
    : d.state === "installed" ? "已关闭"
    : needs === "permission" ? "等你授权后开始"
    : needs === "capability" ? "这副眼镜缺它要用的能力"
    : startError ? "没能开始，请稍后再试"
    : devices.active?.phase !== "connected" ? "等眼镜连上后开始" : "正在等待启动"
  const [busy, setBusy] = useState(false)
  const stopping = useRef(false)
  return (
    <>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        <BreathingDot running={!!activity && !!online && !failure} />
        <Text style={[hubType.cardTitle, {color: c.ink}]}>{d.name}</Text>
      </View>
      {task && <Text style={{marginTop: 8, fontSize: 15, lineHeight: 22, color: c.ink}}>{`任务：${task}`}</Text>}
      <NowText steps={online ? live?.steps ?? [] : []} fallback={status} style={{marginTop: 4, fontSize: 13, lineHeight: 20, color: c.sec}} />
      {!activity && <Text style={{marginTop: 8, fontSize: 13, lineHeight: 20, color: c.weak}}>还没有开始运行</Text>}
      {online && activity && (
        <>
          <Text style={{marginTop: 10, fontSize: 13, lineHeight: 20, color: c.weak}}>
            {record.error ? "运行记录暂时取不到" : record.data ? `本次任务已收到 ${record.data.visual} 张画面、${record.data.audio} 段声音` : "正在读取运行记录…"}
          </Text>
          {failure && <Text testID="experience-run-failure" style={{marginTop: 4, fontSize: 13, lineHeight: 20, color: c.sec}}>{failure}</Text>}
          <Pill testID="refresh-experience-run" label="刷新" variant="outline" busy={record.loading} onPress={() => void record.reload()} />
        </>
      )}
      {frame && <Image testID="experience-frame" accessibilityLabel="这部手机交给本次任务的最新画面" source={{uri: frame}}
        style={{marginTop: 14, width: 120, height: 90, borderRadius: hub.radius.tile, backgroundColor: c.card}} resizeMode="cover" />}
      <Gap h={hub.space.group} />
      <SectionLabel title="它说过的" right={said.length || undefined} />
      {said.length ? said.map(output => <Text key={output.output_id} style={{paddingVertical: 7, fontSize: 14, lineHeight: 21, color: c.ink}}>{output.text.trim()}</Text>)
        : <Text style={{fontSize: 13, lineHeight: 20, color: c.weak}}>还没有回答</Text>}
      {online && <ToolTimeline steps={live?.steps ?? []} />}
      {d.state !== "installed" && <View style={{marginTop: 22}}>
        <Pill label="停下" variant="stop" size="lg" testID="stop-experience-run" busy={busy} onPress={async () => {
          if (stopping.current) return
          stopping.current = true; setBusy(true)
          try {await h.act(confirmed => h.source().api.setEnabled(d.slug, false, confirmed), "strong")}
          finally {stopping.current = false; setBusy(false)}
        }} />
      </View>}
    </>
  )
}
