/**
 * Phone ⇄ Hub end-to-end run for code Experiences, no device (契约 §11.4).
 *
 * Drives the real phone code host (RemoteSubscriptionBackend + CodeRuntimeHost + CodeOutbox, the
 * real SDK binding in an in-process "App") against a real local Hub started with
 * hub-core: AIOS2.0/backend/tests/code_e2e_hub.py. Camera, TTS and notifications are faked.
 *
 *   bun run src/glass-host/code/__e2e__/real-hub.ts <data dir of code_e2e_hub.py>
 *
 * Not part of the unit tests (needs the Hub process). Exit code 0 = every check passed.
 */
import {readFileSync} from "node:fs"
import {defineExperience, type ExperienceHandlers} from "../../../../modules/miniapp/src/experience"
import {MiniappRequestType} from "../../../../modules/miniapp/src/protocol"
import {RemoteSubscriptionBackend} from "../../perception/signals/remote-backend"
import {CodeCamera} from "../code-camera"
import {CodeRuntimeHost} from "../code-host"
import {CodeOutbox, type OutboxItem} from "../code-outbox"
import type {CodeConfig, Clock, HubMethod, MountCode} from "../types"
import {FakeApp, MemoryKv} from "../__tests__/fake-hub"

const dir = process.argv[2]
if (!dir) throw new Error("usage: real-hub.ts <hub data dir>")
const info = JSON.parse(readFileSync(`${dir}/e2e.json`, "utf8")) as {base: string; token: string; gateway: string; device: string}
const POT = "multi-pot-timers", PROMISE = "promise-reminders"
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]).toString("base64")

// ---------------------------------------------------------------- checks
const results: Array<{name: string; ok: boolean; detail?: string}> = []
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({name, ok, ...(detail !== undefined ? {detail: typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)} : {})})
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 400)}` : ""}`)
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function waitFor<T>(what: () => T | Promise<T>, ms = 10_000): Promise<T | undefined> {
  const end = Date.now() + ms
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() > end) return undefined
    await sleep(100)
  }
}

// ---------------------------------------------------------------- transport (same shape as PhoneExperienceHost.request)
const trace: Array<{method: string; path: string; status: number}> = []
let codeHost: CodeRuntimeHost
async function http(path: string, method: HubMethod, body?: unknown, options?: {signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string>}) {
  const abort = new AbortController()
  options?.signal?.addEventListener("abort", () => abort.abort(), {once: true})
  const timer = setTimeout(() => abort.abort(), options?.timeoutMs ?? 12_000)
  try {
    const response = await fetch(info.base + path, {method, signal: abort.signal,
      headers: {Authorization: `Bearer ${info.token}`, "Content-Type": "application/json", ...options?.headers},
      ...(body !== undefined ? {body: JSON.stringify(body)} : {})})
    const result = await response.json() as Record<string, unknown>
    trace.push({method, path: path.split("?")[0], status: response.status})
    const hubNow = Number(response.headers.get("X-AIOS-Now"))
    if (Number.isFinite(hubNow) && hubNow > 0) codeHost?.hubNow(hubNow)
    if (!response.ok) {
      const detail = typeof result?.detail === "string" ? result.detail : JSON.stringify(result?.detail)
      throw Object.assign(new Error(detail), {status: response.status, code: detail})
    }
    return result
  } finally {clearTimeout(timer)}
}
const request = (path: string, method: HubMethod, body?: unknown, options?: {signal?: AbortSignal; timeoutMs?: number}) => http(path, method, body, options)
const debug = (path: string, body?: unknown) => fetch(info.base + path, {method: body === undefined ? "GET" : "POST",
  headers: {"Content-Type": "application/json"}, ...(body !== undefined ? {body: JSON.stringify(body)} : {})}).then(r => r.json()) as Promise<any>
const state = () => debug("/e2e/state")

// ---------------------------------------------------------------- the multi-pot phone package (the App's code)
const ran: Array<{handler: string; data?: unknown}> = []
let askAnswer: unknown, askError: unknown, hangs = 0
const handlers: ExperienceHandlers = {
  async onMount(ev, s) {
    ran.push({handler: "onMount", data: ev.data})
    await s.store.cas("pot/1", (await s.store.get("pot/1")).rev, {mounted: true, version: s.version, user_ref: s.user_ref})
  },
  async onUnmount(ev) {ran.push({handler: "onUnmount", data: ev.data})},
  async onSignal(ev, s) {
    ran.push({handler: "onSignal", data: ev.data})
    await s.timers.schedule({id: "pot-1/step-1", in_ms: 1500, payload: {pot: 1}, fallback: "notify", fallback_text: "一号锅到时间了"})
  },
  async onTimer(ev, s) {
    ran.push({handler: "onTimer", data: ev.data})
    if (String((ev.data as {timer_id: string}).timer_id).startsWith("pot-1/step-1")) {
      const decision = await s.output.speak("一号锅到时间了", {dedupe_key: (ev.data as {timer_id: string}).timer_id})
      ran.push({handler: "speak", data: decision})
      const shot = await s.camera.capture({intent_id: "pot-1/photo", reason: "记一下锅"})
      const written = await s.outputs.write("pot-log", {schema_version: "v1alpha", format: "list", title: "锅的记录", body: {items: [{text: "一号锅第一步完成"}]}},
        {expected_version: null, evidence: [{photo_ref: shot.photo_ref!}]})
      ran.push({handler: "outputs.write", data: written})
      const again = await s.outputs.update("pot-log", current => ({...(current as object), title: "锅的记录（更新）"}))
      ran.push({handler: "outputs.update", data: again})
    }
  },
  async onButton(ev, s) {
    const id = (ev.data as {button_id: string}).button_id
    ran.push({handler: "onButton", data: id})
    if (id === "ask") {
      try {askAnswer = await s.agent.ask("开始第一锅的第二步", {tools: "experience", timeout_ms: 20_000})} catch (error) {askError = error}
    }
    if (id === "fallback") await s.timers.schedule({id: "pot-2/forgotten", in_ms: 1200, payload: {pot: 2}, fallback: "notify", fallback_text: "二号锅到时间了（兜底）"})
    if (id === "hang") {hangs++; await new Promise(() => {})}
  },
  tools: {
    async start_pot_step(args, call, s) {
      const a = args as {pot_id: string; step_id: string; seconds: number}
      ran.push({handler: "tool:start_pot_step", data: {args: a, session_id: call.session_id}})
      const timer = await s.timers.schedule({id: `pot-${a.pot_id}/${a.step_id}`, in_ms: a.seconds * 1000, payload: {pot: Number(a.pot_id)}})
      return {due_at_ms: timer.due_at_ms}
    },
  },
}

// ---------------------------------------------------------------- the phone host, wired like native-experiences.ts
const clock: Clock = {now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>)}
const kv = new MemoryKv()
const spoken: string[] = [], notified: unknown[] = [], outboxShown: OutboxItem[] = [], errors: unknown[] = []
const configs = new Map<string, CodeConfig & {_digest: string}>()
async function config(slug: string) {
  // Same body as /api/v1/platform/products/{id}/experience-config (the catalog only lists store releases).
  const doc = await debug(`/e2e/config/${slug}`) as {digest: string; code?: CodeConfig}
  return {...doc.code!, _digest: doc.digest}
}
const owner = "dev.aios.multitimer"
const app = new FakeApp(() => defineExperience(handlers), owner)
let backend: RemoteSubscriptionBackend
codeHost = new CodeRuntimeHost({
  request, kv, clock, app,
  camera: host => new CodeCamera({kv, now: () => host.now(), available: async () => true, permitted: async () => true,
    take: async () => ({photo_ref: "pho_e2e_1", width: 32, height: 16}), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout}),
  local: {
    speak: async (_owner, text) => {spoken.push(text); return "played"},
    notify: async item => {notified.push(item); return "posted"},
    readPhoto: async () => ({base64: TINY_JPEG, mime: "image/jpeg"}),
  },
  unmount: async who => {await codeHost.unmounted(who, "suspended"); await backend.unmount(who)},
  userId: () => null,
  report: error => {errors.push(error); console.log("host report:", (error as Error)?.message ?? error)},
})
app.host = codeHost
const outbox = new CodeOutbox({request, clock, kv, waitEnabled: () => true, enabled: () => true,
  notify: async item => {outboxShown.push(item); return "posted"}, report: error => errors.push(error)})

async function main() {
  // A glasses source, the way the glass gateway opens one.
  const opened = await http("/api/v1/glass/signals/sources", "POST", {connection_id: "e2e-connection"}, {headers: {"X-AIOS-Glass-Gateway-Token": info.gateway}}) as {lease_id: string}
  // The gateway keeps the 45 s source lease alive with signal reports (empty here, like a quiet room).
  let reportSeq = 0
  const heartbeat = setInterval(() => void http("/api/v1/glass/signals", "POST", {lease_id: opened.lease_id, sequence: ++reportSeq,
    report: {timezone: "Asia/Shanghai", readings: []}}, {headers: {"X-AIOS-Glass-Gateway-Token": info.gateway}}).catch(error => console.log("heartbeat:", (error as Error).message)), 10_000)
  const pot = await config(POT), promise = await config(PROMISE)
  configs.set(POT, pot)
  check("experience-config: pot has code.phone, promise is server-only", !!pot.phone && !promise.phone && !!promise.server, {pot: pot.phone, promise: promise.server})
  codeHost.register(owner, POT, pot)
  let mountedCode: MountCode | undefined
  backend = new RemoteSubscriptionBackend({
    request: (path, method, body, signal) => request(path, method, body, {signal}),
    waitEnabled: () => true, hostSdk: "0.5.0",
    resolve: async who => who === owner ? {slug: POT, digest: pot._digest, packageName: pot.phone!.package_name, packageDigest: pot.phone!.digest} : null,
    onWake: () => {}, isCode: () => true,
    onMounted: (who, result) => {mountedCode = result.code as MountCode; codeHost.mounted(who, mountedCode)},
    onReality: (who, event, epoch) => codeHost.realityEvent(who, event, epoch),
    onCode: (slug, event) => codeHost.hubCodeEvent(slug, event as never),
    onEpoch: () => codeHost.epochChanged(),
    onError: error => console.log("poll error:", (error as Error)?.message),
  })
  backend.start(); outbox.start()

  // ---- 1. mount → lifecycle install → onMount
  const mounted = await backend.mount(owner)
  check("PUT mount with host_sdk", mounted.ok, mounted)
  check("mount returns code block (mount_id, user_ref, opaque installation, pending install)",
    !!mountedCode?.mount_id && mountedCode.user_ref?.length === 24 && mountedCode.pending_lifecycle?.[0] === "install", mountedCode)
  await waitFor(() => ran.find(r => r.handler === "onMount"))
  const acks = await waitFor(async () => (await state()).acks.find((a: any) => a.slug === POT && a.runtime === "phone"))
  check("lifecycle install acked with the package version", acks?.version === "0.6.0", acks)
  const s1 = await state()
  const potStore = s1.store.find((r: any) => r.slug === POT && r.key === "pot/1")
  check("onMount: store key with '/' via CAS, session.version = package version", potStore && JSON.parse(potStore.value).version === "0.6.0", potStore)

  // ---- 2. pot.boiling signal → onSignal → timers.schedule → local fire → onTimer → speak → receipt; outputs write
  await debug("/e2e/signal", {})
  check("Reality wake reached onSignal", !!await waitFor(() => ran.find(r => r.handler === "onSignal")), ran)
  const timer = await waitFor(() => ran.find(r => r.handler === "onTimer"), 8000)
  check("phone timer fired locally (POST fire 200) → onTimer, fired_by phone", (timer?.data as any)?.fired_by === "phone", timer)
  const speak = await waitFor(() => ran.find(r => r.handler === "speak"))
  check("speak went through the gate: played / phone_local", (speak?.data as any)?.outcome === "played" && (speak?.data as any)?.delivery === "phone_local", speak)
  check("Host played TTS", !!await waitFor(() => spoken.includes("一号锅到时间了")), spoken)
  const receipt = await waitFor(async () => (await state()).outputs.find((o: any) => o.slug === POT && o.kind === "speak" && o.receipt))
  check("speak receipt recorded on the Hub", receipt?.receipt === "played", receipt)
  const written = await waitFor(() => ran.find(r => r.handler === "outputs.update"), 8000)
  const first = ran.find(r => r.handler === "outputs.write")?.data as any
  check("outputs.write with photo evidence (auto image upload) → string version + evidence_entry_ids",
    typeof first?.version === "string" && first?.evidence_entry_ids?.length === 1, first)
  check("outputs.update read→write with the string version", typeof (written?.data as any)?.version === "string" && (written?.data as any)?.version !== first?.version, written)

  // ---- 3. at-most-once timer: second fire is refused; onTimer ran once
  const mountId = mountedCode!.mount_id
  let again: any
  try {await request(`/api/v1/phone/perception/experiences/${POT}/code/timers/${encodeURIComponent("pot-1/step-1")}/fire`, "POST", {mount_id: mountId, fired_at_ms: Date.now()})} catch (error) {again = error}
  check("second fire of the same timer → 409 TIMER_ALREADY_FIRED", again?.status === 409 && again?.code === "TIMER_ALREADY_FIRED", {status: again?.status, code: again?.code})
  check("onTimer ran exactly once for pot-1/step-1", ran.filter(r => r.handler === "onTimer" && (r.data as any).timer_id === "pot-1/step-1").length === 1)

  // ---- 4. tool through the kernel port (Hub → events → phone → tool-results)
  const direct = await debug(`/e2e/tool/${POT}/start_pot_step`, {pot_id: "3", step_id: "a", seconds: 60})
  check("kernel code tool → phone handler → tool-results → ToolOutcome succeeded", direct?.status === "succeeded" || /succeeded/.test(JSON.stringify(direct)), direct)

  // ---- 5. agent.ask from a phone handler; the model calls this package's tool, which runs nested on the phone
  await codeHost.appRequest(owner, {type: MiniappRequestType.AIOS_CODE_LOCAL_EVENT, event: {type: "button", data: {button_id: "ask", action: "press", source: "ui"}}})
  await waitFor(() => askAnswer || askError, 25_000)
  const nested = ran.find(r => r.handler === "tool:start_pot_step" && (r.data as any).args.step_id === "b")
  check("agent.ask → model → x_multi_pot_timers__start_pot_step on the phone (nested) → answer", !!askAnswer && !!nested, {askAnswer, askError: (askError as Error)?.message ?? askError, nested})

  // ---- 6. phone timer not fired by the phone → Hub fallback notify after the 15 s grace → outbox → notification
  await codeHost.appRequest(owner, {type: MiniappRequestType.AIOS_CODE_LOCAL_EVENT, event: {type: "button", data: {button_id: "fallback", action: "press", source: "ui"}}})
  await waitFor(() => codeHost.timers.armedIds(owner).includes("pot-2/forgotten"))
  codeHost.timers.untrack(owner, "pot-2/forgotten")   // as if the phone process had died
  const fallback = await waitFor(() => outboxShown.find(i => i.text.includes("二号锅")), 25_000)
  check("unclaimed phone timer → Hub fallback notify → outbox → local notification", !!fallback, outboxShown)
  let late: any
  try {await request(`/api/v1/phone/perception/experiences/${POT}/code/timers/${encodeURIComponent("pot-2/forgotten")}/fire`, "POST", {mount_id: mountId, fired_at_ms: Date.now()})} catch (error) {late = error}
  check("late phone fire after the Hub fallback → 409 (at most once)", late?.status === 409, {status: late?.status, code: late?.code})

  // ---- 7. promise-reminders on server Deno
  const proposed = await debug(`/e2e/tool/${PROMISE}/propose_promise`, {task: "周五把合同发给王总", quote: "我周五发"})
  check("server tool propose_promise ran in Deno (timers + outputs.write)", /succeeded/.test(JSON.stringify(proposed)), proposed)
  const pushedNotify = await waitFor(() => outboxShown.find(i => i.slug === PROMISE && i.text.startsWith("承诺到期")), 15_000)
  check("server timer → Deno onTimer → notify → outbox → phone notification", !!pushedNotify, outboxShown)
  const pushedSpeak = await waitFor(() => spoken.find(t => t.startsWith("记得：")), 15_000)
  check("server speak → phone_push code event (no mount of that slug) → Host TTS", !!pushedSpeak, spoken)
  const pushReceipt = await waitFor(async () => (await state()).outputs.find((o: any) => o.slug === PROMISE && o.kind === "speak" && o.receipt), 8000)
  check("receipt without mount_id accepted for the pushed speak", pushReceipt?.receipt === "played", pushReceipt)
  const listed = await debug(`/e2e/tool/${PROMISE}/list_promises`, {})
  check("list_promises reads the Assets output back", JSON.stringify(listed).includes("周五把合同发给王总"), listed)

  const rewound = await debug("/e2e/schedule-catchup", {})
  const digest = await waitFor(async () => (await state()).store.find((r: any) => r.slug === PROMISE && r.key.startsWith("digest/")), 30_000)
  const value = digest ? JSON.parse(digest.value) : null
  const st = await state()
  check("schedule catch_up once → Deno onSchedule", value?.catch_up === true, digest ?? {rewound, deliveries: st.deliveries, disabled: st.scheduler_disabled, enabled: st.enabled})
  check("net.fetch through the Hub proxy (https://api.gbif.org)", value?.status === 200 && value?.bytes > 0, value)
  check("agent.ask (fake model, schema) answered on the server", value?.summary === "周五把合同发给王总", value)
  check("digest notify reached the phone inbox", !!await waitFor(() => outboxShown.find(i => i.text.startsWith("今日承诺")), 10_000), outboxShown)

  await debug("/e2e/utterance", {text: "好的，提醒我"})
  check("server onUtterance reply (solicited) → pushed to phone TTS", !!await waitFor(() => spoken.includes("收到：好的，提醒我"), 15_000), spoken)

  // ---- 8. crash policy: three handler timeouts → health suspended + unmount; re-mount refused
  for (let i = 0; i < 3; i++) {
    await codeHost.appRequest(owner, {type: MiniappRequestType.AIOS_CODE_LOCAL_EVENT, event: {type: "button", data: {button_id: "hang", action: "press", source: "ui"}}})
  }
  const suspended = await waitFor(async () => (await state()).health.find((h: any) => h.slug === POT && h.state === "suspended"), 60_000)
  check("3 crashes in 10 min → POST health suspended", !!suspended && codeHost.isSuspended(POT), {suspended, hangs, restarts: app.restarts})
  check("suspended: the mount was released", backend.mountId(owner) === null)
  const remount = await backend.mount(owner)
  check("re-mount while suspended → EXPERIENCE_SUSPENDED", !remount.ok && JSON.stringify(remount).includes("EXPERIENCE_SUSPENDED"), remount)
  const systemNotice = await waitFor(() => outboxShown.find(i => i.slug === POT && i.text.includes("暂停")), 10_000)
  check("platform notice about the suspension reached the phone", !!systemNotice, outboxShown.map(i => i.text))

  // ---- 9. logs
  codeHost.flushLogs(POT)
  const logs = await waitFor(async () => (await state()).logs.filter((l: any) => l.slug === POT && l.runtime === "phone"), 8000)
  check("phone logs accepted by the Hub", (logs?.length ?? 0) > 0, logs?.slice(-3))
  const bad = trace.filter(t => t.status === 422 || t.status === 404 && !t.path.includes("/fire"))
  check("no 422 / unexpected 404 on any phone call", bad.length === 0, bad)

  clearInterval(heartbeat); backend.close(); outbox.stop()
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  if (errors.length) console.log("host errors:", errors.map(e => (e as Error)?.message ?? String(e)))
  process.exit(failed.length ? 1 : 0)
}
main().catch(error => {console.error(error); process.exit(2)})
