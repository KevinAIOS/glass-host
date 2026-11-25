import React, {useEffect, useState, useSyncExternalStore} from "react"
import {Alert, Linking, Text, View} from "react-native"
import {getLocales} from "expo-localization"
import {MessageCircle, ShieldCheck, Radio, CirclePlay, SlidersHorizontal} from "lucide-react-native"
import type {
  ActivityView,
  ExperienceConfig,
  ExperienceProduct,
  JsonObject,
} from "../../../aios/packages/runtime-client/src/index"
import {runtimeWorkbench as runtime, runtimeVoice, setVoiceResident} from "./runtime-host"
import {mcpForms, mcpResponses} from "./runtime-workbench-inputs"
import {Action, Body, Field, Footnote, Group, Heading, Row, usePalette} from "./ui"
import {type as typography} from "./theme"
import {workbenchCopy} from "./copy"
import {AccountPanel} from "./AccountPanel"

export type WorkbenchScreen =
  | "workbench"
  | "conversation"
  | "sessions"
  | "running"
  | "experiences"
  | "runtime-permissions"
  | "connector"
const cn = getLocales()[0]?.languageCode === "zh"
const c = cn ? workbenchCopy.zh : workbenchCopy.en
const t = (zh: string, en: string) => (cn ? zh : en)
const textValue = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback)
const mode = (value: string | null | undefined) =>
  value === "guardian" ? t("守护任务", "Guardian") : t("实时体验", "Real-time Experience")
const isActive = (activity: ActivityView | null) =>
  !!activity && ["active", "starting", "stopping"].includes(activity.status)
function inputLabel(config: ExperienceConfig) {
  if (config.input_kind === "runtime_events") return c.runtimeInput
  const visual = config.observation_policy?.visual?.source_enabled === true
  const audio = config.observation_policy?.audio?.source_enabled === true
  if (visual && audio) return c.glassesInput
  if (visual) return c.glassesVisualInput
  if (audio) return c.glassesAudioInput
  return c.textInput
}
function dateLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(cn ? "zh-CN" : "en-US", {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"})
}

export function RuntimeWorkbench({screen, open}: {screen: WorkbenchScreen; open(screen: WorkbenchScreen): void}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  const p = usePalette()
  const [action, setAction] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [draft, setDraft] = useState("")
  const [selectedProduct, setSelected] = useState<ExperienceProduct | null>(null)
  const selected = state.experiences.find((item) => item.product_id === selectedProduct?.product_id) ?? selectedProduct
  const [config, setConfig] = useState<ExperienceConfig | null>(null)
  const [context, setContext] = useState("")
  const [catalog, setCatalog] = useState<ExperienceProduct[] | null>(null)
  const focusId = state.focus?.sessionId
  const session = state.sessions.find((item) => item.session_id === focusId)
  const tasks = Object.values(state.activities).filter((item): item is ActivityView => isActive(item))
  const approvals = Object.values(state.approvals).flat()
  const pendingRuns = Object.values(state.runs)
    .flat()
    .filter((run) => !["completed", "cancelled", "failed"].includes(run.status))
  const run = async (key: string, fn: () => Promise<unknown>) => {
    const contextVersion = runtime.getSnapshot().experienceContextVersion
    const current = () => screen !== "experiences" || contextVersion === runtime.getSnapshot().experienceContextVersion
    setAction(key)
    runtime.clearError()
    try {
      await fn()
    } catch (error) {
      if (current()) runtime.reportError(error)
    } finally {
      if (current()) setAction(null)
    }
  }
  const showSession = (sessionId: string) => {
    open("conversation")
    void run("session", () => runtime.selectSession(sessionId))
  }
  const refresh = () => void run("refresh", async () => {
    if (screen === "experiences") await runtime.refreshExperiences()
    else await runtime.refresh()
  })
  const refreshExperienceDetail = async (productId: string, contextVersion: number) => {
    await runtime.refreshExperiences({force: true})
    if (contextVersion !== runtime.getSnapshot().experienceContextVersion) return
    setConfig(null)
    // The public launch-config endpoint requires an enabled installation.
    if (!runtime.getSnapshot().experiences.find((item) => item.product_id === productId)?.enabled) return
    const next = await runtime.client().experiences.config(productId)
    if (contextVersion === runtime.getSnapshot().experienceContextVersion) setConfig(next)
  }
  const disconnect = () =>
    Alert.alert(c.disconnect, c.disconnectDetail, [
      {text: c.cancel, style: "cancel"},
      {text: c.disconnect, style: "destructive", onPress: () => void run("disconnect", () => runtime.disconnect())},
    ])
  const stop = (activity: ActivityView) =>
    Alert.alert(
      t("停止这个任务？", "Stop this task?"),
      t(
        "停止后将不再接收新的感知输入。已有对话会保留。",
        "The task will stop receiving new input. Its conversation remains available.",
      ),
      [
        {text: c.cancel, style: "cancel"},
        {
          text: c.stop,
          style: "destructive",
          onPress: () => void run(activity.activity_id, () => runtime.stopActivity(activity)),
        },
      ],
    )
  useEffect(() => {
    setDraft("")
  }, [focusId])
  useEffect(() => {
    if (screen === "experiences" && runtime.getSnapshot().connection !== "off" && runtime.getConnectorCredentials())
      void runtime.refreshExperiences().catch(() => undefined)
  }, [screen])
  useEffect(() => {
    setSelected(null); setConfig(null); setContext(""); setCatalog(null); setAction(null)
  }, [state.experienceContextVersion])
  const messageList = focusId ? state.histories[focusId] ?? [] : []
  const outputs = (focusId ? state.outputs[focusId] ?? [] : []).filter((output) => {
    if (!output.text) return false
    if (
      output.delivery_kind === "direct_response" &&
      messageList.some((message) => message.role === "assistant" && message.run_id === output.run_id)
    )
      return false
    return true
  })
  const icon = (Icon: typeof MessageCircle) => <Icon color={p.primary} size={19} strokeWidth={1.8} />
  if (screen === "connector")
    return (
      <>
        {!!state.error && <ErrorNote message={state.error} />}
        <ConnectorSettings action={action} run={run} disconnect={disconnect} />
      </>
    )
  if (state.connection === "off" || (state.connection === "error" && !runtime.getConnectorCredentials()))
    return (
      <>
        <View style={{paddingVertical: 22, gap: 14}}>
          <MessageCircle size={36} strokeWidth={1.3} color={p.primary} />
          <Text style={[typography.heading, {color: p.ink}]}>{c.welcome}</Text>
          <Body>{c.welcomeDetail}</Body>
        </View>
        <Action label={c.connect} id="runtime-connect" onPress={() => open("connector")} />
        {!!state.error && <ErrorNote message={state.error} />}
      </>
    )
  if (screen === "experiences" && ["idle", "loading"].includes(state.experienceStatus))
    return <Body>{t("正在读取 Experience 列表…", "Loading Experiences…")}</Body>
  if (screen === "experiences" && state.experienceError)
    return <>
      <Body>{state.experienceError === "sign_in_required"
        ? t("请先登录 AIOS 账号，再查看和安装 Experience。", "Sign in to your AIOS account to view and install Experiences.")
        : t("Experience 列表暂时无法读取，请稍后刷新。", "The Experience library is unavailable. Refresh it shortly.")}</Body>
      <Footnote>{t("文字对话与正在运行的任务仍可继续使用。", "Chat and running tasks remain available.")}</Footnote>
      <Action label={t("前往账号设置", "Open account settings")} onPress={() => open("connector")} id="experience-account-settings" />
      <Action label={c.refresh} secondary busy={action === "refresh"} onPress={refresh} />
    </>
  return (
    <>
      {!!state.error && <ErrorNote message={state.error} />}
      {state.connection === "connecting" && <Body>{c.connecting}</Body>}
      {screen === "workbench" && (
        <>
          <Group>
            <Row
              title={state.label || "AIOS"}
              subtitle={state.connection === "online" ? c.connected : c.reconnectHint}
              icon={icon(Radio)}
              onPress={() => open("connector")}
              id="runtime-connection"
            />
          </Group>
          <Action
            label={c.newChat}
            id="runtime-new-chat"
            onPress={() =>
              void run("new", async () => {
                await runtime.createChat()
                open("conversation")
              })
            }
            busy={action === "new"}
          />
          {focusId && (
            <Group>
              <Row
                title={session?.title || c.conversation}
                subtitle={c.continueChat}
                icon={icon(MessageCircle)}
                onPress={() => showSession(focusId)}
                id="runtime-continue"
              />
            </Group>
          )}
          <Heading>{c.workspace}</Heading>
          <Group>
            <Row
              title={c.sessions}
              icon={icon(MessageCircle)}
              value={String(state.sessions.length)}
              onPress={() => open("sessions")}
              id="runtime-sessions"
            />
            <Row
              title={c.running}
              icon={icon(CirclePlay)}
              value={String(tasks.length + pendingRuns.length)}
              onPress={() => open("running")}
              id="runtime-running"
            />
            <Row
              title={c.experiences}
              icon={icon(SlidersHorizontal)}
              value={state.experienceStatus === "ready" ? String(state.experiences.length) : "—"}
              onPress={() => open("experiences")}
              id="runtime-experiences"
            />
            <Row
              title={c.permissions}
              icon={icon(ShieldCheck)}
              value={
                approvals.length + state.mcpInputs.length
                  ? String(approvals.length + state.mcpInputs.length)
                  : c.noPending
              }
              onPress={() => open("runtime-permissions")}
              id="runtime-permissions"
            />
          </Group>
          <Footnote>{c.focusRule}</Footnote>
          <Action
            label={
              runtimeVoice.isActive()
                ? t("关闭眼镜语音", "Turn off glasses voice")
                : t("开启眼镜语音", "Turn on glasses voice")
            }
            id="runtime-voice-toggle"
            secondary
            busy={action === "voice"}
            disabled={state.connection !== "online"}
            onPress={() =>
              void run("voice", () => {
                // The assistant is resident by default; turning it off here holds it off for this run.
                const on = !runtimeVoice.isActive()
                setVoiceResident(on)
                return on ? runtimeVoice.start() : runtimeVoice.stop()
              })
            }
          />
          {!!state.voiceStatus && <Body>{state.voiceStatus}</Body>}
          {state.capability?.mode === "compatibility" && <Footnote>{c.compatibility}</Footnote>}
        </>
      )}
      {screen === "sessions" && (
        <>
          <Field
            label={c.findSession}
            value={query}
            onChangeText={setQuery}
            placeholder={c.findSession}
            testID="runtime-session-search"
          />
          <Group>
            {state.sessions
              .filter((item) => item.title.toLowerCase().includes(query.toLowerCase()))
              .map((item) => (
                <Row
                  key={item.session_id}
                  title={item.title || c.conversation}
                  subtitle={`${dateLabel(item.created_at)}${
                    state.activities[item.session_id] && isActive(state.activities[item.session_id])
                      ? ` · ${mode(state.activities[item.session_id]?.experience_mode)}`
                      : ""
                  }`}
                  value={item.session_id === focusId ? c.selected : undefined}
                  onPress={() => showSession(item.session_id)}
                  id={`session-${item.session_id}`}
                />
              ))}
          </Group>
          {!state.sessions.length && <Body>{c.noSessions}</Body>}
          <Action
            label={c.newChat}
            onPress={() =>
              void run("new", async () => {
                await runtime.createChat()
                open("conversation")
              })
            }
            busy={action === "new"}
          />
          <Action label={c.refresh} secondary onPress={refresh} busy={action === "refresh"} />
        </>
      )}
      {screen === "conversation" && (
        <>
          <Group>
            <Row
              title={session?.title || c.conversation}
              subtitle={
                focusId && isActive(state.activities[focusId])
                  ? mode(state.activities[focusId]?.experience_mode)
                  : "Chat"
              }
              onPress={() => open("sessions")}
            />
          </Group>
          {!messageList.length && !outputs.length && (
            <View style={{paddingVertical: 28}}>
              <Body>{c.emptyChat}</Body>
            </View>
          )}
          {messageList.map((message) => (
            <Message
              key={message.message_id}
              mine={message.role === "user"}
              label={message.role === "user" ? c.you : "AIOS"}
              text={message.content_parts
                .map((part) => (part.type === "text" ? part.text : t("［图片］", "[Image]")))
                .join("\n")}
            />
          ))}
          {outputs.map((output) => (
            <Message
              key={output.output_id}
              label={output.delivery_kind === "notification" ? c.notification : "AIOS"}
              text={output.text}
            />
          ))}
          {!!state.voiceStatus && <Footnote>{state.voiceStatus}</Footnote>}
          {!!focusId && state.pendingSessions.includes(focusId) && <Body>{c.replying}</Body>}
          <Field
            label={c.message}
            value={draft}
            onChangeText={setDraft}
            multiline
            placeholder={c.messagePlaceholder}
            testID="runtime-message-input"
            style={{minHeight: 94, maxHeight: 190, textAlignVertical: "top"}}
          />
          <Action
            label={c.send}
            id="runtime-send"
            disabled={!draft.trim() || state.connection !== "online"}
            onPress={() => {
              const value = draft
              setDraft("")
              void run("send", () => runtime.submitText(value))
            }}
          />
          {pendingRuns
            .filter((item) => item.session_id === focusId)
            .map((item) => (
              <Action
                key={item.run_id}
                label={c.cancelReply}
                secondary
                busy={action === item.run_id}
                onPress={() => void run(item.run_id, () => runtime.cancelRun(item.run_id))}
              />
            ))}
          <Footnote>{c.focusRule}</Footnote>
        </>
      )}
      {screen === "running" && (
        <>
          {!tasks.length && !pendingRuns.length && <Body>{c.noTasks}</Body>}
          {tasks.map((task) => (
            <View key={task.activity_id} style={{marginBottom: 20}}>
              <Group>
                <Row
                  title={
                    state.experiences.find((item) => item.product_id === task.experience_product_id)?.name ||
                    state.sessions.find((item) => item.session_id === task.session_id)?.title ||
                    c.experiences
                  }
                  subtitle={`${mode(task.experience_mode)} · ${task.status === "stopping" ? c.stopping : c.active}`}
                  onPress={() => showSession(task.session_id)}
                />
              </Group>
              <Action
                label={c.stop}
                destructive
                secondary
                disabled={task.status === "stopping"}
                busy={action === task.activity_id}
                onPress={() => stop(task)}
              />
            </View>
          ))}
          {pendingRuns.map((item) => (
            <View key={item.run_id} style={{marginBottom: 20}}>
              <Group>
                <Row
                  title={
                    state.sessions.find((session) => session.session_id === item.session_id)?.title || c.conversation
                  }
                  subtitle={item.status === "waiting" ? c.waiting : c.replying}
                  onPress={() => showSession(item.session_id)}
                />
              </Group>
              <Action
                label={c.cancelReply}
                secondary
                onPress={() => void run(item.run_id, () => runtime.cancelRun(item.run_id))}
                busy={action === item.run_id}
              />
            </View>
          ))}
          <Action label={c.refresh} secondary onPress={refresh} busy={action === "refresh"} />
          <Footnote>{c.tasksRule}</Footnote>
        </>
      )}
      {screen === "experiences" && (
        <>
          {selected ? (
            <>
              <Action
                label={c.allExperiences}
                secondary
                onPress={() => {
                  setSelected(null)
                  setConfig(null)
                  setContext("")
                }}
              />
              <Heading>{selected.name}</Heading>
              <Body>{selected.summary}</Body>
              {config && (
                <>
                  <Group>
                    <Row title={c.mode} value={mode(config.mode)} />
                    <Row title={c.version} value={config.version} />
                    <Row title={c.input} value={inputLabel(config)} />
                  </Group>
                  <Footnote>{c.frozenPolicy}</Footnote>
                  {config.observation_policy?.visual?.source_enabled && <Body>{c.requiresCamera}</Body>}
                  {config.observation_policy?.audio?.source_enabled && <Body>{c.requiresMicrophone}</Body>}
                  <Field
                    label={c.context}
                    placeholder={c.contextHint}
                    value={context}
                    onChangeText={setContext}
                    multiline
                  />
                  <Action
                    label={c.start}
                    id="runtime-start-experience"
                    busy={action === "start"}
                    disabled={!state.experiences.find((item) => item.product_id === selected.product_id)?.enabled}
                    onPress={() =>
                      void run("start", async () => {
                        const accepted = await runtime.startExperience(selected.product_id, context)
                        open(accepted.activity.experience_mode === "realtime" ? "conversation" : "running")
                      })
                    }
                  />
                  <Delegation
                    product={selected}
                    busy={action === "delegate"}
                    onChange={(enabled) =>
                      void run("delegate", () => runtime.setDelegation(selected.product_id, enabled))
                    }
                  />
                </>
              )}
              <Action
                label={
                  state.experiences.find((item) => item.product_id === selected.product_id)?.enabled
                    ? c.disable
                    : c.enable
                }
                secondary
                busy={action === "enable"}
                onPress={() =>
                  void run("enable", async () => {
                    const version = runtime.getSnapshot().experienceContextVersion
                    await runtime
                      .client()
                      .experiences.setEnabled(
                        selected.product_id,
                        !state.experiences.find((item) => item.product_id === selected.product_id)?.enabled,
                      )
                    await refreshExperienceDetail(selected.product_id, version)
                  })
                }
              />
              <Action
                label={c.checkUpdate}
                secondary
                busy={action === "update"}
                onPress={() =>
                  void run("update", async () => {
                    const result = await runtime.client().experiences.checkUpdate(selected.product_id)
                    if (result.update_available)
                      Alert.alert(c.checkUpdate, `${c.updateAvailable} ${textValue(result.latest_version)}`, [
                        {text: c.cancel, style: "cancel"},
                        {
                          text: c.installUpdate,
                          onPress: () =>
                            void run("update", async () => {
                              const version = runtime.getSnapshot().experienceContextVersion
                              await runtime
                                .client()
                                .experiences.install(
                                  selected.product_id,
                                  !!runtime.getSnapshot().experiences.find((item) => item.product_id === selected.product_id)?.enabled,
                                )
                              await refreshExperienceDetail(selected.product_id, version)
                            }),
                        },
                      ])
                    else Alert.alert(c.checkUpdate, c.upToDate)
                  })
                }
              />
              {selected.uninstallable !== false && (
                <Action
                  label={c.uninstall}
                  destructive
                  secondary
                  onPress={() =>
                    Alert.alert(c.uninstall, c.uninstallDetail, [
                      {text: c.cancel, style: "cancel"},
                      {
                        text: c.uninstall,
                        style: "destructive",
                        onPress: () =>
                          void run("uninstall", async () => {
                            await runtime.client().experiences.uninstall(selected.product_id)
                            setSelected(null)
                            setConfig(null)
                            await runtime.refreshExperiences({force: true})
                          }),
                      },
                    ])
                  }
                />
              )}
            </>
          ) : (
            <>
              <Body>{c.experienceIntro}</Body>
              <Heading>{c.installed}</Heading>
              <Group>
                {state.experiences.map((product) => (
                  <Row
                    key={product.product_id}
                    title={product.name}
                    subtitle={product.summary}
                    value={product.enabled ? c.enabled : c.disabled}
                    onPress={() =>
                      void run(product.product_id, async () => {
                        setSelected(product)
                        setContext("")
                        setConfig(null)
                        if (!product.enabled) return
                        const version = runtime.getSnapshot().experienceContextVersion
                        const next = await runtime.client().experiences.config(product.product_id)
                        if (version === runtime.getSnapshot().experienceContextVersion) setConfig(next)
                      })
                    }
                    id={`experience-${product.product_id}`}
                  />
                ))}
              </Group>
              {!state.experiences.length && <Footnote>{c.noExperiences}</Footnote>}
              <Action label={c.refresh} secondary id="runtime-refresh-experiences" busy={action === "refresh"} onPress={refresh} />
              <Action
                label={c.browseExperiences}
                secondary
                busy={action === "catalog"}
                onPress={() =>
                  void run("catalog", async () => {
                    const version = runtime.getSnapshot().experienceContextVersion
                    const products = await runtime.client().experiences.catalog()
                    if (version === runtime.getSnapshot().experienceContextVersion) setCatalog(products)
                  })
                }
              />
              {catalog && (
                <>
                  <Heading>{c.available}</Heading>
                  <Group>
                    {catalog
                      .filter(
                        (item) => !state.experiences.some((installed) => installed.product_id === item.product_id),
                      )
                      .map((product) => (
                        <Row
                          key={product.product_id}
                          title={product.name}
                          subtitle={product.summary}
                          value={c.install}
                          onPress={() =>
                            Alert.alert(`${c.install} ${product.name}`, product.summary, [
                              {text: c.cancel, style: "cancel"},
                              {
                                text: c.install,
                                onPress: () =>
                                  void run(product.product_id, async () => {
                                    await runtime.client().experiences.install(product.product_id, true)
                                    await runtime.refreshExperiences({force: true})
                                  }),
                              },
                            ])
                          }
                        />
                      ))}
                  </Group>
                </>
              )}
            </>
          )}
        </>
      )}
      {screen === "runtime-permissions" && (
        <>
          <Body>{c.approvalIntro}</Body>
          <Heading>{c.pendingApproval}</Heading>
          {!approvals.length && !state.mcpInputs.length && <Footnote>{c.noPendingDetail}</Footnote>}
          {approvals.map((approval) => (
            <View key={approval.approval_id} style={{marginBottom: 20}}>
              <Group>
                <Row title={textValue(approval.title, c.toolRequest)} subtitle={textValue(approval.tool_name)} />
                <Row title={c.requestDetail} subtitle={textValue(approval.arguments_summary, c.noDetails)} />
                <Row
                  title={c.conversation}
                  value={
                    state.sessions.find((item) => item.session_id === approval.session_id)?.title || c.conversation
                  }
                  onPress={() => showSession(approval.session_id)}
                />
              </Group>
              <Action
                label={c.allowOnce}
                busy={action === approval.approval_id}
                onPress={() => void run(approval.approval_id, () => runtime.decideApproval(approval, "allow_once"))}
                id={`allow-${approval.approval_id}`}
              />
              <Action
                label={c.reject}
                secondary
                busy={action === approval.approval_id}
                onPress={() => void run(approval.approval_id, () => runtime.decideApproval(approval, "reject"))}
                id={`reject-${approval.approval_id}`}
              />
            </View>
          ))}
          {state.mcpInputs.map((request) => (
            <McpInput key={textValue(request.request_id)} request={request} run={run} />
          ))}
          <Heading>{c.phonePermissions}</Heading>
          <Group>
            <Row
              title={c.systemSettings}
              subtitle={c.systemSettingsDetail}
              onPress={() => void run("settings", () => Linking.openSettings())}
            />
          </Group>
          <Action label={c.refresh} secondary busy={action === "refresh"} onPress={refresh} />
        </>
      )}
    </>
  )
}

function ErrorNote({message}: {message: string}) {
  return (
    <View style={{marginBottom: 18}}>
      <Body error>{message}</Body>
    </View>
  )
}
function Message({text, label, mine = false}: {text: string; label: string; mine?: boolean}) {
  const p = usePalette()
  return (
    <View
      style={{alignSelf: mine ? "flex-end" : "flex-start", width: mine ? "90%" : "100%", marginVertical: 10, gap: 6}}>
      <Text style={[typography.caption, {color: p.muted, paddingHorizontal: 4}]}>{label}</Text>
      <View style={{backgroundColor: mine ? p.soft : p.panel, padding: 16, borderRadius: 16}}>
        <Text selectable style={[typography.body, {color: p.ink}]}>
          {text}
        </Text>
      </View>
    </View>
  )
}
function ConnectorSettings({
  action,
  run,
  disconnect,
}: {
  action: string | null
  run(key: string, fn: () => Promise<unknown>): Promise<void>
  disconnect(): void
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  const [address, setAddress] = useState(state.baseUrl)
  const [code, setCode] = useState("")
  const [label, setLabel] = useState(t("我的手机", "My phone"))
  const paired = !!runtime.getConnectorCredentials()
  return (
    <>
      <Body>{c.connectorIntro}</Body>
      {paired ? (
        <>
          <Heading>{state.label}</Heading>
          <Group>
            <Row title={c.address} subtitle={state.baseUrl} />
            <Row title={c.status} value={state.connection === "online" ? c.connected : c.disconnected} />
          </Group>
          <Action
            label={c.reconnect}
            secondary
            onPress={() => void run("reconnect", () => runtime.reconnect())}
            busy={action === "reconnect"}
          />
          <Action
            label={c.disconnect}
            destructive
            secondary
            onPress={disconnect}
            busy={action === "disconnect"}
            id="runtime-disconnect"
          />
          {!!runtime.getConnectorCredentials()?.token && <AccountPanel credentials={runtime.getConnectorCredentials()!} chinese={cn}
            invalidate={() => runtime.invalidateExperiences()} refresh={() => runtime.refreshExperiences({force: true})} />}
        </>
      ) : (
        <>
          <Field
            label={c.address}
            value={address}
            onChangeText={setAddress}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="http://192.168.1.10:4316"
            testID="connector-address"
          />
          <Field
            label={c.pairCode}
            value={code}
            onChangeText={setCode}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            testID="connector-code"
          />
          <Field label={c.phoneName} value={label} onChangeText={setLabel} testID="connector-label" />
          <Action
            label={c.connect}
            busy={action === "pair"}
            disabled={!address.trim() || !code.trim() || !label.trim()}
            id="connector-pair"
            onPress={() =>
              void run("pair", async () => {
                await runtime.pair(address, code, label)
                setCode("")
              })
            }
          />
        </>
      )}
      <Footnote>{c.pairHelp}</Footnote>
      {state.capability?.mode === "compatibility" && <Body>{c.compatibility}</Body>}
    </>
  )
}
function Delegation({
  product,
  busy,
  onChange,
}: {
  product: ExperienceProduct
  busy: boolean
  onChange(enabled: boolean): void
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  const entry = state.delegation.find((item) => item.product_id === product.product_id)
  const allowed = !!entry?.delegation_contract
  return (
    <>
      <Heading>{c.delegation}</Heading>
      <Body>{allowed ? c.delegationDetail : c.delegationUnavailable}</Body>
      {allowed && (
        <Action
          label={entry?.delegation_granted ? c.revokeDelegation : c.allowDelegation}
          secondary
          busy={busy}
          onPress={() =>
            entry?.delegation_granted
              ? onChange(false)
              : Alert.alert(c.allowDelegation, c.delegationConfirm, [
                  {text: c.cancel, style: "cancel"},
                  {text: c.allowDelegation, onPress: () => onChange(true)},
                ])
          }
        />
      )}
    </>
  )
}
function McpInput({request, run}: {request: JsonObject; run(key: string, fn: () => Promise<unknown>): Promise<void>}) {
  const [responses, setResponses] = useState<Record<string, Record<string, string>>>({})
  const forms = mcpForms(request.input_requests)
  const id = textValue(request.request_id)
  const answer = (decision: "accept" | "decline") =>
    void run(id, async () => {
      await runtime.client().approvals.respondMcpInput(id, mcpResponses(forms, responses, decision))
      setResponses({})
      await runtime.refresh()
    })
  return (
    <View style={{marginBottom: 20}}>
      <Heading>{textValue(request.tool_name, c.toolRequest)}</Heading>
      {forms.map((form) => (
        <View key={form.id} style={{marginBottom: 12}}>
          <Body>{form.message}</Body>
          {form.supported ? (
            form.fields.map((field) => {
              const selected = responses[form.id]?.[field.key] ?? ""
              const set = (value: string) =>
                setResponses((previous) => ({...previous, [form.id]: {...previous[form.id], [field.key]: value}}))
              const options = field.type === "boolean" ? ["true", "false"] : field.choices
              if (options.length)
                return (
                  <View key={field.key}>
                    <Heading>{field.label}</Heading>
                    <Group>
                      {options.map((option) => (
                        <Row
                          key={option}
                          title={
                            field.type === "boolean" ? (option === "true" ? t("是", "Yes") : t("否", "No")) : option
                          }
                          value={selected === option ? c.selected : undefined}
                          onPress={() => set(option)}
                        />
                      ))}
                    </Group>
                  </View>
                )
              return (
                <Field
                  key={field.key}
                  label={`${field.label}${field.required ? " *" : ""}`}
                  value={selected}
                  onChangeText={set}
                  secureTextEntry={field.secret}
                  keyboardType={field.type === "number" || field.type === "integer" ? "numeric" : "default"}
                />
              )
            })
          ) : (
            <Body>{c.inputUnavailable}</Body>
          )}
        </View>
      ))}
      {!forms.length && <Body>{c.inputUnavailable}</Body>}
      {!!forms.length && (
        <>
          <Action
            label={c.submitAnswer}
            disabled={forms.some((form) => !form.supported)}
            onPress={() => answer("accept")}
          />
          <Action label={c.reject} secondary onPress={() => answer("decline")} />
        </>
      )}
    </View>
  )
}
