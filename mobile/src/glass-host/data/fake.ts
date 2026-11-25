/**
 * FakePhoneApi: an in-memory AIOS backend for phase 2. It keeps state, so the
 * design's "after" pages follow from real actions: swap the realtime one, answer
 * a question, stop a meeting, delete an output. It returns `needs_confirm` for
 * the same actions the phone contract lists, so screens behave the same against
 * the real backend. Every response has the phone contract's shape.
 */
import {ApiError, type HubApi} from "./api"
import {InstallLinkError, type RedeemResult} from "./install-link"
import {callNameAcceptable, cleanCallName, type AccountView} from "./call-name"
import * as seed from "./seed"
import {DAY, HOUR, MIN} from "./seed"
import type {
  OutputFallbackChoice,
  CallNameResult,
  Me,
  PrivacySummary,
  Story,
  ActionResult,
  Answer,
  AssetsPage,
  Capability,
  Consent,
  ConsentChange,
  DeveloperPage,
  Device,
  Entry,
  ExperienceDetail,
  ExperienceRow,
  Feedback,
  HeldOutput,
  Home,
  InboxItem,
  MarketCard,
  MarketPage,
  MyExperiences,
  Output,
  OutputFormat,
  OutputSummary,
  PermissionChange,
  PermissionRow,
  PermissionUsage,
  Reader,
  UserSettings,
  AssistantSettings,
} from "./types"

type Exp = seed.SeedExperience & {state: "installed" | "enabled" | "running"; startedAt?: number; statusLine?: string}
type Ask = {item: InboxItem; preview?: string}
type Out = {output_id: string; experience: {slug: string; name: string}; created_at: number; summary?: string; output: Output}

/** What the fake knows about the glasses; the real device state comes from DeviceGateway. */
export type FakeDevice = {state: Device["state"]; name: string; battery: number; remainingMinutes: number; hasCamera: boolean}
export type Scenario = "full" | "no-glasses" | "nearby" | "empty" | "offline" | "lite-glasses"

const placeholderPngs = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPoaasBAAMwAY8TX+Q5AAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOIyy4CAAJmATx5C+XGAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNYMb8PAAPIAdbdA95CAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPIjvIBAAJFARLKzsShAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYtXgZAAO+AeT2K1PLAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOoyksCAAKwAUupu6mkAAAAAElFTkSuQmCC",
]
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const formatLabel: Record<OutputFormat, string> = {
  report: "Report",
  timeline: "Timeline",
  list: "List",
  metric: "Metric",
  gallery: "Gallery",
  document: "Document",
}
export const capabilityOfPermission: Record<string, Capability | undefined> = {
  "aios.permission.camera": "camera",
  "aios.permission.microphone": "microphone",
  "aios.permission.speaker": "speaker",
}

const FAKE_REDEEM_ERRORS: Record<string, [string, number]> = {
  expired: ["INSTALL_LINK_EXPIRED", 410],
  used: ["INSTALL_LINK_USED", 409],
  snapshot: ["RELEASE_SNAPSHOT_MISSING", 409],
  stopped: ["DISTRIBUTION_STOPPED", 409],
  empty: ["CHANNEL_EMPTY", 409],
  cohort: ["NOT_IN_COHORT", 403],
  self: ["CHANNEL_SELF_ONLY", 403],
}

export class FakePhoneApi implements HubApi {
  private exps = new Map<string, Exp>()
  private asks: Ask[] = []
  private outs: Out[] = []
  private entries = new Map<string, Entry | null>()
  private settings: UserSettings = clone(seed.interrupt)
  /** Remembered action / data-share consents per Experience (D1's 记住的同意). */
  private remembered = new Map<string, Consent[]>()
  private heldList: HeldOutput[] = []
  private installedApps = new Set(seed.apps.filter((a) => a.installed).map((a) => a.id))
  private device: FakeDevice = {state: "connected", name: "AIOS Glass G1", battery: 82, remainingMinutes: 300, hasCamera: true}
  private offline = false
  /** Latency so loading states and the install spinner are visible. */
  latency = 0
  readonly now: () => number

  constructor(options: {now?: () => number; scenario?: Scenario; latency?: number} = {}) {
    this.now = options.now ?? (() => Date.now())
    this.latency = options.latency ?? 0
    this.reset(options.scenario ?? "full")
  }

  /** Back to a design scenario (used by the 开发者 page and by tests/previews). */
  reset(scenario: Scenario = "full") {
    const now = this.now()
    this.exps.clear()
    for (const e of seed.experiences) {
      const state: Exp["state"] = e.running ? "running" : e.enabled ? "enabled" : "installed"
      this.exps.set(e.slug, {
        ...clone(e),
        state,
        startedAt: e.running ? now - e.running.minutesAgo * MIN : undefined,
        statusLine: e.running?.statusLine,
      })
    }
    this.asks = seed.inbox.map((a) => ({item: {...clone(a.item), created_at: now - a.minutesAgo * MIN}, preview: a.preview}))
    this.outs = seed.outputs.map((o) => materialize(o, now))
    this.entries.clear()
    seed.materials.forEach(({e, ago}) => this.entries.set(e.entry_id, fillEntry(e, now - ago * MIN)))
    for (const [id, value] of Object.entries(seed.personalityCited)) this.entries.set(id, value)
    this.outs.forEach((o) => {
      if (o.output.format !== "gallery") return
      o.output.body.items.forEach((item, i) => {
        if (!this.entries.has(item.entry_id))
          this.entries.set(item.entry_id, imageEntry(item.entry_id, o.created_at, placeholderPngs[i % placeholderPngs.length]))
      })
    })
    this.settings = clone(seed.interrupt)
    this.heldList = seed.held.map((h) => ({...h, at: now - h.minutesAgo * MIN})).map(({minutesAgo, ...h}) => h as HeldOutput)
    this.remembered = new Map([["meeting-notes", [{category: "action_approval", resource: "email.send", state: "allowed"}]]])
    this.device = {state: "connected", name: "AIOS Glass G1", battery: 82, remainingMinutes: 300, hasCamera: true}
    this.offline = false
    if (scenario === "no-glasses") {
      this.device = {...this.device, state: "none"}
      for (const e of this.exps.values()) e.state = "installed"
      this.exps.forEach((e) => (e.installed = false))
      this.asks = []
    }
    if (scenario === "empty") {
      this.exps.forEach((e) => {
        e.installed = false
        e.state = "installed"
      })
      this.asks = []
    }
    if (scenario === "nearby") this.device = {...this.device, state: "nearby_unreachable"}
    if (scenario === "offline") this.offline = true
    if (scenario === "lite-glasses") this.device = {state: "connected", name: "Lumen Air", battery: 64, remainingMinutes: 540, hasCamera: false}
  }
  setOffline(value: boolean) {
    this.offline = value
  }
  setDevice(patch: Partial<FakeDevice>) {
    if (patch.state !== undefined && patch.state !== this.device.state)
      for (const e of this.exps.values()) this.clearThisTime(e)
    this.device = {...this.device, ...patch}
  }

  private clearThisTime(e: Exp) {
    for (const p of e.permissions ?? []) if (p.state === "this_time") p.state = "not_allowed"
  }

  private async respond<T>(value: () => T): Promise<T> {
    if (this.latency) await new Promise((r) => setTimeout(r, this.latency))
    if (this.offline) throw new ApiError("连不上网", "offline")
    const result = value()
    for (const e of this.exps.values()) if (e.state !== "running") this.clearThisTime(e)
    return clone(result)
  }
  private exp(slug: string) {
    const e = this.exps.get(slug)
    if (!e || !e.installed) throw new ApiError(`没有这个 Experience：${slug}`, "not_found", 404)
    return e
  }
  private nameOf(slug: string) {
    return this.exps.get(slug)?.name ?? seed.extraNames[slug] ?? slug
  }
  private missingCapabilities(e: seed.SeedExperience): Capability[] {
    if (this.device.state === "none") return []
    return (e.requires ?? []).filter((cap) => cap === "camera" && !this.device.hasCamera)
  }
  private needs(e: Exp): ExperienceRow["needs"] | undefined {
    if (e.permissions?.some((p) => p.requires && p.state !== "allowed" && p.state !== "while_running" && p.state !== "this_time")) return "permission"
    if (e.needsGlasses && this.device.state !== "connected") return "glasses"
    if (this.missingCapabilities(e).length) return "capability"
    return undefined
  }
  private row(e: Exp): ExperienceRow {
    const needs = e.mode === "guardian" ? this.needs(e) : undefined
    return {
      slug: e.slug,
      name: e.name,
      mode: e.mode,
      state: e.state,
      ...(e.mode === "guardian" && !needs && e.trigger ? {trigger_summary: e.trigger} : {}),
      ...(needs ? {needs} : {}),
    }
  }
  private installed(mode?: "realtime" | "guardian") {
    const order = (slug: string) => {
      const i = seed.guardianOrder.indexOf(slug)
      return i < 0 ? 99 : i
    }
    return [...this.exps.values()]
      .filter((e) => e.installed && (!mode || e.mode === mode))
      .sort((a, b) => (a.mode === "guardian" && b.mode === "guardian" ? order(a.slug) - order(b.slug) : 0))
  }
  private pending() {
    return this.asks.filter((a) => a.item.state === "pending").sort((a, b) => b.item.created_at - a.item.created_at)
  }

  // ---------------------------------------------------------------- phone contract
  home(): Promise<Home> {
    return this.respond(() => {
      const pending = this.pending()
      return {
        schema_version: "v1alpha",
        device:
          this.device.state === "none"
            ? {state: "none"}
            : this.device.state === "connected"
            ? {
                state: "connected",
                name: this.device.name,
                battery_pct: this.device.battery,
                remaining_minutes: this.device.remainingMinutes,
                has_camera: this.device.hasCamera,
              }
            : {state: this.device.state, name: this.device.name, has_camera: this.device.hasCamera},
        needs_you: {
          count: pending.length,
          items: pending.slice(0, 3).map(({item, preview}) => ({
            item_id: item.item_id,
            experience_name: this.nameOf(item.experience),
            question: preview ?? item.question,
            ...(item.kind === "permission" ? {kind_label: "授权请求"} : {}),
            created_at: item.created_at,
          })),
        },
        happening: this.installed()
          .filter((e) => e.state === "running")
          .map((e) => ({
            slug: e.slug,
            name: e.name,
            mode: e.mode,
            started_at: e.startedAt ?? this.now(),
            status_line: this.device.state === "connected" ? e.statusLine ?? "正在工作" : phoneMicLine(e.statusLine),
          })),
        guarding: this.installed("guardian")
          .filter((e) => e.state === "enabled")
          .map((e) => this.row(e)),
      }
    })
  }
  experiences(): Promise<MyExperiences> {
    return this.respond(() => ({
      schema_version: "v1alpha",
      realtime: this.installed("realtime").map((e) => this.row(e)),
      guardian: this.installed("guardian").map((e) => this.row(e)),
    }))
  }
  experience(slug: string): Promise<ExperienceDetail> {
    return this.respond(() => {
      const e = this.exp(slug)
      const dev = seed.developers.find((d) => d.developer_id === e.developerId)!
      const missing = this.missingCapabilities(e)
      const statusLine =
        e.state === "running"
          ? this.device.state === "connected"
            ? `${firstPart(e.statusLine)} · ${Math.round((this.now() - (e.startedAt ?? this.now())) / MIN)} 分钟`
            : "眼镜断了 · 改用手机麦克风接着记"
          : missing.length && this.device.state === "connected"
          ? `现在戴的 ${this.device.name} 没有摄像头 · 换回 G1 它才工作`
          : e.state === "enabled"
          ? e.mode === "guardian"
            ? e.slug === "gesture-frame"
              ? "守候中 · 今天存了 6 张"
              : "守候中"
            : e.idleLine?.replace("关着 · 打开之后，", "开着 · ") ?? "开着"
          : this.needs(e) === "permission" && e.permissions?.some((p) => p.state === "not_allowed")
          ? `装好了 · 在等${e.permissions.find((p) => p.requires && p.state === "not_allowed")?.name.replace("眼镜", "") ?? "授权"}`
          : e.idleLine ?? "关着"
      return {
        schema_version: "v1alpha",
        slug: e.slug,
        name: e.name,
        mode: e.mode,
        state: e.state,
        status_line: statusLine,
        categories: e.categories,
        developer: {developer_id: dev.developer_id, name: dev.name},
        description: e.description,
        ...(e.mode === "guardian" ? {wakes_when: e.wakesWhen ?? []} : {}),
        reminders: e.reminders ?? [],
        outputs: this.outs
          .filter((o) => o.experience.slug === slug)
          .slice(0, 20)
          .map((o) => summaryOf(o)),
        permissions: (e.permissions ?? []).map(({last_used_ago, requires, ...p}) => ({
          ...p,
          ...(last_used_ago ? {last_used_at: this.now() - last_used_ago} : {}),
          ...(p.state !== "never_requested" && e.state === "running" && requires ? {in_use: true} : {}),
        })) as PermissionRow[],
        shares_with_developer: !!e.sharesWithDeveloper,
      }
    })
  }
  setOutputFallback(slug: string, choice: OutputFallbackChoice): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      this.exp(slug)
      this.outputFallbacks.set(slug, choice)
      return {ok: true}
    })
  }
  private outputFallbacks = new Map<string, OutputFallbackChoice>()
  setEnabled(slug: string, enabled: boolean, confirmed = false): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const e = this.exp(slug)
      if (e.mode === "guardian") {
        e.state = enabled ? (e.state === "running" ? "running" : "enabled") : "installed"
        return {ok: true}
      }
      if (!enabled) {
        if (e.state === "running" && !confirmed)
          return {ok: false, needs_confirm: {title: `关掉${e.name}？`, message: stopMessage(e, this.now()), action_label: "关掉"}}
        e.state = "installed"
        return {ok: true}
      }
      const busy = this.installed("realtime").find((o) => o.slug !== slug && o.state === "running")
      if (busy && !confirmed)
        return {
          ok: false,
          needs_confirm: {
            title: `换成${e.name}？`,
            message: `${busy.name}${stopMessage(busy, this.now()).replace("它", "").replace("关掉就停下", "换了它就停下")}`,
            action_label: "换",
          },
        }
      for (const other of this.installed("realtime")) if (other.slug !== slug) other.state = "installed"
      e.state = e.state === "running" ? "running" : "enabled"
      return {ok: true}
    })
  }
  stop(slug: string, confirmed = false): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const e = this.exp(slug)
      if (e.state !== "running") return {ok: true}
      if (!confirmed) return {ok: false, needs_confirm: {title: `停下${e.name}？`, message: stopMessage(e, this.now()).replace("关掉就停下", "停下之后"), action_label: "停下"}}
      e.state = "enabled"
      if (e.slug === "meeting-notes" && !this.asks.some((a) => a.item.item_id === seed.afterStopAsk.item.item_id))
        this.asks.push({item: {...clone(seed.afterStopAsk.item), created_at: this.now()}, preview: seed.afterStopAsk.preview})
      return {ok: true}
    })
  }
  setPermission(slug: string, permission: string, state: PermissionChange["state"], confirmed = false): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const e = this.exp(slug)
      const p = e.permissions?.find((x) => x.permission === permission)
      if (!p) throw new ApiError("它没有申请过这项权限", "invalid", 400)
      if (state === "this_time" && e.state !== "running") throw new ApiError("它现在没有正在进行的工作，不能选择「只在这次」", "invalid", 409)
      const inUse = e.state === "running" && p.requires && p.state !== "never_requested"
      if (state === "not_allowed" && inUse && !confirmed)
        return {
          ok: false,
          needs_confirm: {
            title: `收回${p.name}？`,
            message: `${e.name}正在用${p.name}记录这场会。收回后它马上停下，已经记下的会留着。`,
            action_label: "收回",
          },
        }
      p.state = state
      if (state === "not_allowed" && inUse) e.state = "enabled"
      return {ok: true}
    })
  }
  async permissions(slug: string): Promise<PermissionRow[]> {
    return (await this.experience(slug)).permissions
  }
  permissionUsage(slug: string, limit = 100): Promise<PermissionUsage[]> {
    return this.respond(() =>
      (this.exp(slug).permissions ?? [])
        .filter((p) => p.last_used_ago)
        .map((p, i) => ({
          use_id: `use_${slug.replace(/-/g, "_")}_${i}`,
          permission: p.permission,
          activity_id: `act_${slug.replace(/-/g, "_")}`,
          at: this.now() - p.last_used_ago!,
        }))
        .slice(0, limit),
    )
  }
  consents(slug: string): Promise<Consent[]> {
    return this.respond(() => {
      const e = this.exp(slug)
      const sensory = (e.permissions ?? [])
        .filter((p) => p.state !== "never_requested")
        .map((p) => ({category: "permission" as const, resource: p.permission, state: p.state as Consent["state"]}))
      return [...sensory, ...(this.remembered.get(slug) ?? [])]
    })
  }
  setConsent(slug: string, change: ConsentChange): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      this.exp(slug)
      const list = this.remembered.get(slug) ?? []
      const existing = list.find((c) => c.category === change.category && c.resource === change.resource)
      if (!existing) throw new ApiError("没有记住过这项同意", "invalid", 422)
      existing.state = change.state
      return {ok: true}
    })
  }
  inbox(state: InboxItem["state"] = "pending"): Promise<InboxItem[]> {
    return this.respond(() =>
      state === "pending" ? this.pending().map((a) => a.item) : this.asks.filter((a) => a.item.state === state).map((a) => a.item),
    )
  }
  answer(itemId: string, answer: Answer): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const ask = this.asks.find((a) => a.item.item_id === itemId)
      if (!ask || ask.item.state !== "pending") throw new ApiError("这个问题已经不需要回答了", "not_found", 404)
      if (answer.kind !== ask.item.kind) throw new ApiError("回答的种类不对", "invalid", 400)
      if (ask.item.kind === "permission" && answer.outcome === "answered") {
        const e = this.exps.get(ask.item.experience)
        if (answer.granted && answer.lasts === "this_time" && e?.state !== "running")
          throw new ApiError("它现在没有正在进行的工作，不能选择「只在这次」", "invalid", 409)
        const p = e?.permissions?.find((x) => x.permission === (ask.item as Extract<InboxItem, {kind: "permission"}>).permission.permission)
        if (p) p.state = answer.granted ? (answer.lasts === "this_time" ? "this_time" : "allowed") : "not_allowed"
      }
      ask.item.state = answer.outcome === "answered" ? "answered" : "dismissed"
      return {ok: true}
    })
  }
  market(query: {category?: string; q?: string; cursor?: string} = {}): Promise<MarketPage> {
    return this.respond(() => {
      const q = query.q?.trim()
      let list = seed.experiences.filter((e) => !(e.slug === "social-assist-live"))
      if (query.category && query.category !== "全部") list = list.filter((e) => e.categories.includes(query.category!))
      if (q) list = list.filter((e) => [e.name, e.summary, e.description, ...e.categories].some((t) => t.includes(q)))
      else if (!query.category || query.category === "全部")
        list = seed.marketOrder.map((slug) => list.find((e) => e.slug === slug)!).filter(Boolean)
      return {
        schema_version: "v1alpha",
        ...(query.category ? {category: query.category} : {}),
        ...(q ? {query: q} : {}),
        items: list.map((e) => this.card(e)),
        next_cursor: null,
        // 这周想让你试试 — only on the unfiltered page, same as the backend.
        ...(!query.category && !q
          ? {featured: {story_id: seed.story.story_id, title: seed.story.title, subtitle: seed.story.subtitle}}
          : {}),
      }
    })
  }
  private card(e: seed.SeedExperience): MarketCard {
    const dev = seed.developers.find((d) => d.developer_id === e.developerId)!
    const missing = this.missingCapabilities(e)
    return {
      product_id: e.productId,
      slug: e.slug,
      name: e.name,
      summary: e.summary,
      mode: e.mode,
      categories: e.categories,
      developer: {developer_id: dev.developer_id, name: dev.name},
      installed: !!this.exps.get(e.slug)?.installed,
      ...(this.device.state === "none"
        ? {device_fit: "no_glasses" as const}
        : missing.length
        ? {device_fit: "missing_capability" as const, missing}
        : {device_fit: "ok" as const}),
    }
  }
  developer(developerId: string): Promise<DeveloperPage> {
    return this.respond(() => {
      const dev = seed.developers.find((d) => d.developer_id === developerId)
      if (!dev) throw new ApiError("没有这个开发者", "not_found", 404)
      return {
        schema_version: "v1alpha",
        developer: {developer_id: dev.developer_id, name: dev.name},
        bio: dev.bio,
        verified: dev.verified,
        experiences: seed.experiences.filter((e) => e.developerId === developerId && e.slug !== "social-assist-live").map((e) => this.card(e)),
      }
    })
  }
  assets(query: {format?: OutputFormat; experience?: string; q?: string; cursor?: string} = {}): Promise<AssetsPage> {
    return this.respond(() => {
      const q = query.q?.trim()
      const items = this.outs
        .filter((o) => !query.format || o.output.format === query.format)
        .filter((o) => !query.experience || o.experience.slug === query.experience)
        .filter((o) => !q || searchText(o).includes(q))
        .sort((a, b) => b.created_at - a.created_at)
        .map(summaryOf)
      return {schema_version: "v1alpha", items, next_cursor: null}
    })
  }
  asset(outputId: string): Promise<Reader> {
    return this.respond(() => {
      const o = this.outs.find((x) => x.output_id === outputId)
      if (!o) throw new ApiError("这份产出已经删掉了", "not_found", 404)
      const cited: Record<string, Entry | null> = {}
      for (const id of citesOf(o.output)) cited[id] = this.entries.get(id) ?? null
      return {schema_version: "v1alpha", output_id: o.output_id, experience: o.experience, output: o.output, cited}
    })
  }
  deleteAsset(outputId: string, confirmed = false): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const o = this.outs.find((x) => x.output_id === outputId)
      if (!o) return {ok: true}
      if (!confirmed)
        return {
          ok: false,
          needs_confirm: {
            title: `删掉「${o.output.title}」？`.slice(0, 30),
            message: `删掉就找不回来了，${o.experience.name}不会再生成一份。`,
            action_label: "删掉",
          },
        }
      this.outs = this.outs.filter((x) => x !== o)
      return {ok: true}
    })
  }
  interruptSettings(): Promise<UserSettings> {
    return this.respond(() => this.settings)
  }
  saveInterruptSettings(settings: UserSettings): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      this.settings = clone(settings)
      return {ok: true}
    })
  }

  held(limit = 50): Promise<HeldOutput[]> {
    return this.respond(() => this.heldList.slice(0, limit))
  }
  feedback(feedback: Feedback): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const item = this.heldList.find((h) => h.output_ref === feedback.output_ref)
      if (!item) throw new ApiError("没有这条提醒", "not_found", 404)
      const hours = {mute_1h: 1, mute_today: 24 - new Date(this.now()).getHours()}[feedback.action as "mute_1h" | "mute_today"]
      if (feedback.action.startsWith("mute_")) {
        this.settings.block_list = this.settings.block_list.filter((b) => b.experience !== item.experience)
        this.settings.block_list.push({experience: item.experience, ...(hours ? {until: this.now() + hours * HOUR} : {})})
      }
      if (feedback.action === "dismissed") this.heldList = this.heldList.filter((h) => h !== item)
      return {ok: true}
    })
  }

  /**
   * 安装测试版 (fake): any well-formed code installs the first Experience not yet
   * installed. A code that starts with an error code's word walks that error, e.g.
   * `expired-…`, `used-…`, `snapshot-…`, `stopped-…`, `empty-…`, `cohort-…`.
   */
  redeemInstallLink(token: string): Promise<RedeemResult> {
    return this.respond((): RedeemResult => {
      const refused = FAKE_REDEEM_ERRORS[token.split(/[-_]/)[0].toLowerCase()]
      if (refused) throw new InstallLinkError(refused[0], refused[1])
      const e = [...this.exps.values()].find((x) => !x.installed)
      if (!e) throw new InstallLinkError("INSTALL_LINK_NOT_FOUND", 404)
      e.installed = true
      e.state = e.mode === "guardian" ? "enabled" : "installed"
      return {ok: true, installed: {slug: e.slug, name: e.name, version: "0.1.0", channel: "cohort", product_id: `experience:${e.slug}`}}
    })
  }

  // ---------------------------------------------------------------- extras (not in the contract yet)
  install(productId: string): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const e = [...this.exps.values()].find((x) => x.productId === productId)
      if (!e) throw new ApiError("没有这个 Experience", "not_found", 404)
      e.installed = true
      if (e.mode === "guardian") e.state = "enabled"
      else {
        const busy = this.installed("realtime").some((o) => o.slug !== e.slug && o.state !== "installed")
        e.state = busy ? "installed" : "enabled"
      }
      return {ok: true}
    })
  }
  uninstall(slug: string, confirmed = false): Promise<ActionResult> {
    return this.respond((): ActionResult => {
      const e = this.exp(slug)
      if (!confirmed) {
        const n = this.outs.filter((o) => o.experience.slug === slug).length
        return {
          ok: false,
          needs_confirm: {
            title: `卸载「${e.name}」？`,
            message: e.uninstallNote ?? (n ? `它的 ${n} 份产出会留在 Assets 里，给它的授权会一起收回。` : "给它的授权会一起收回。"),
            action_label: "卸载",
          },
        }
      }
      e.installed = false
      e.state = "installed"
      e.permissions?.forEach((p) => (p.state = p.state === "never_requested" ? p.state : "not_allowed"))
      return {ok: true}
    })
  }
  categories(): Promise<string[]> {
    return this.respond(() => seed.categories)
  }

  // ---------------------------------------------------------------- local-only data for screens the contract does not cover
  /** Adds the permission question an Experience asks the first time it needs something (P0ExpFirstPerm). */
  requestFirstUse(slug: string, permission: string) {
    const e = this.exps.get(slug)
    const p = e?.permissions?.find((x) => x.permission === permission)
    if (!e || !p || p.state !== "never_requested") return
    const itemId = `ask_first${slug.replace(/-/g, "")}`.slice(0, 40)
    if (this.asks.some((a) => a.item.item_id === itemId)) return
    this.asks.push({
      item: {
        schema_version: "v1alpha",
        item_id: itemId,
        experience: slug,
        kind: "permission",
        question: `「${e.name}」想用${p.name}`,
        detail: "看你手上在做什么，该翻面、该放盐的时候说一声。",
        written_by: "system",
        created_at: this.now(),
        state: "pending",
        permission: {permission},
      },
    })
    e.state = "running"
    e.startedAt = this.now()
    e.statusLine = "正在看你做饭"
  }
  /** 契约形状（phone/v1alpha Story）：块里的 Experience 换成整张卡。 */
  story(id: string): Promise<Story> {
    if (id !== seed.story.story_id) throw new ApiError("没有这个专题", "not_found", 404)
    return this.respond(() => ({
      ...seed.story,
      // The contract says at least one block, so the generated type is a tuple;
      // the seed has eight and map() cannot prove that to TypeScript.
      blocks: seed.story.blocks.map((block): Story["blocks"][number] =>
        block.type === "experience"
          ? {type: "experience", card: this.card(seed.experiences.find((e) => e.slug === block.slug)!)}
          : {type: block.type, text: block.text!},
      ) as Story["blocks"],
    }))
  }
  starters() {
    return this.respond(() => seed.starterSlugs.map((s) => this.card(seed.experiences.find((e) => e.slug === s)!)))
  }
  marketDetail(slug: string) {
    return this.respond(() => {
      const e = seed.experiences.find((x) => x.slug === slug)
      if (!e) throw new ApiError("没有这个 Experience", "not_found", 404)
      const exp = this.exps.get(slug)
      return {
        card: this.card(e),
        description: e.description,
        keepRate: e.keepRate,
        reminders: e.marketReminders ?? (e.reminders ?? []).map((r) => [r, ""] as [string, string]),
        outputs: e.marketOutputs ?? [],
        permissions: e.marketPermissions ?? (e.permissions ?? []).map((p) => [p.name, p.purpose] as [string, string]),
        enabled: exp?.installed ? exp.state !== "installed" : false,
        deviceName: this.device.name,
      }
    })
  }
  recent() {
    return this.respond(() => seed.recent.map((r) => ({...r, at: this.now() - r.minutesAgo * MIN})))
  }
  apps() {
    return this.respond(() => seed.apps.map((a) => ({...a, installed: this.installedApps.has(a.id)})))
  }
  deleteApp(id: string) {
    return this.respond(() => {
      this.installedApps.delete(id)
      return {ok: true as const}
    })
  }
  privacy() {
    return this.respond(() => seed.privacy)
  }
  /** 隐私 · 按 Experience 看, read back out of the per-capability design data. */
  privacySummary(): Promise<PrivacySummary> {
    return this.respond(() => {
      const byUser = new Map<string, PrivacySummary["items"][number]>()
      for (const group of seed.privacy)
        for (const user of group.users) {
          const key = `${user.kind}:${user.slug}`
          const row = byUser.get(key) ?? {slug: user.slug, name: user.name, kind: user.kind === "App" ? "app" : "experience", permissions: []}
          row.permissions.push({permission: `aios.permission.${group.capability}`, name: group.capability, state: user.usage})
          byUser.set(key, row)
        }
      return {schema_version: "v1alpha", items: [...byUser.values()]}
    })
  }
  /** 助手音色: all four providers selectable in the fake source. */
  private assistantPackage: string | null = null
  private assistantView(): AssistantSettings {
    const rows = [
      ["kola", "可乐（默认）", "kokoro:zf_xiaoyi"], ["doubao", "豆包", "doubao:zh_female_xiaohe_uranus_bigtts"],
      ["qwen", "通义千问", "qwen:Sunny"], ["zhipu", "智谱", "zhipu:tongtong"],
    ] as const
    const chosen = this.assistantPackage ?? "kola"
    return {schema_version: "v1alpha", enabled: true, package_id: chosen, selected_package_id: this.assistantPackage,
      effective_package_id: chosen, applies: "next_activation", voice: rows.find((r) => r[0] === chosen)?.[2],
      packages: rows.map(([id, name, voice]) => ({package_id: id, display_name: name, description: "", available: true,
        reason: "available", is_default: id === "kola", voice}))}
  }
  assistantSettings(): Promise<AssistantSettings> {
    return this.respond(() => this.assistantView())
  }
  saveAssistantSettings(packageId: string | null): Promise<AssistantSettings> {
    return this.respond(() => {
      this.assistantPackage = packageId
      return this.assistantView()
    })
  }
  /** 称呼: unset until the person sets one on the 账号 page. */
  private callName: string | null = null
  me(): Promise<Me> {
    return this.respond(() => ({signed_in: true, user: {user_id: "local", phone: "+8613800000000", call_name: this.callName}}))
  }
  setCallName(name: string): Promise<CallNameResult> {
    return this.respond((): CallNameResult => {
      if (!callNameAcceptable(name)) return {ok: false, error: {message: "称呼不能是空的"}}
      this.callName = cleanCallName(name)
      return {ok: true, call_name: this.callName}
    })
  }
  account(): Promise<AccountView> {
    return this.respond(() => ({callName: this.callName, phone: "+8613800000000"}))
  }
  firmware() {
    return this.respond(() => seed.firmware)
  }
  /** Full-text snippets for the Assets search (not in AssetsPage). */
  snippets(q: string) {
    return this.respond(() => {
      const out: Record<string, string> = {}
      for (const o of this.outs) {
        const text = bodyText(o.output)
        const i = text.indexOf(q)
        if (i >= 0 && !o.output.title.includes(q)) out[o.output_id] = `…${text.slice(Math.max(0, i - 10), i + 16)}…`
      }
      return out
    })
  }
  experienceName(slug: string) {
    return this.nameOf(slug)
  }
}

// ------------------------------------------------------------------ helpers
function phoneMicLine(line?: string) {
  const tail = line?.split(" · ").slice(1).join(" · ")
  return tail ? `已切到手机麦克风 · ${tail}` : "已切到手机麦克风"
}
const firstPart = (line?: string) => line?.split(" · ")[0] ?? "正在工作"
function stopMessage(e: Exp, now: number) {
  const minutes = Math.round((now - (e.startedAt ?? now)) / MIN)
  return `它正在记录这场会（${minutes} 分钟）。关掉就停下，已经记下的会留着。`
}
function summaryOf(o: Out): OutputSummary {
  return {
    output_id: o.output_id,
    format: o.output.format,
    title: o.output.title,
    ...(o.summary ? {summary: o.summary} : {}),
    experience: o.experience,
    created_at: o.created_at,
  }
}
function materialize(o: (typeof seed.outputs)[number], now: number): Out {
  const created = now - o.ago * MIN
  const output = clone(o.output)
  if (output.format === "timeline") output.body.items.forEach((i) => (i.at = i.at <= 0 ? now + i.at * MIN : i.at))
  if (output.format === "metric")
    output.body.metrics.forEach((m) => m.series?.forEach((s, i) => (s.at = s.at < 1000 ? created - (6 - i) * DAY : s.at)))
  return {output_id: o.output_id, experience: o.experience, created_at: created, summary: o.summary, output}
}
function fillEntry(e: Partial<Entry> & {entry_id: string; kind: Entry["kind"]}, at: number): Entry {
  const entry = clone(e) as Entry
  entry.schema_version = "v1alpha"
  entry.created_at = at
  if (entry.event) {
    entry.event.occurred_at = at - 800
    entry.event.delivered_at = at - 200
  }
  if (entry.evidence) (entry.evidence as {captured_at: number}).captured_at = at - 1000
  return entry
}
function imageEntry(id: string, at: number, data: string): Entry {
  return {
    schema_version: "v1alpha",
    entry_id: id,
    kind: "image",
    created_at: at,
    written_by: "developer",
    image: {mime: "image/png", width: 1, height: 1, data_base64: data},
  } as Entry
}
export function citesOf(output: Output): string[] {
  const ids = new Set<string>()
  const add = (list?: string[]) => list?.forEach((id) => ids.add(id))
  const blocks = (list: Output extends never ? never : import("./types").OutputBlock[]) =>
    list.forEach((b) => {
      if ("cites" in b) add(b.cites as string[] | undefined)
      if (b.type === "bullets") b.items.forEach((i) => add(i.cites as string[] | undefined))
      if (b.type === "image") ids.add(b.entry_id)
    })
  switch (output.format) {
    case "report":
      output.body.sections.forEach((s) => blocks(s.blocks))
      break
    case "document":
      blocks(output.body.blocks)
      break
    case "timeline":
    case "list":
      output.body.items.forEach((i) => add(i.cites))
      break
    case "metric":
      output.body.metrics.forEach((m) => add(m.cites))
      break
    case "gallery":
      output.body.items.forEach((i) => ids.add(i.entry_id))
      break
  }
  return [...ids]
}
export function bodyText(output: Output): string {
  const parts: string[] = [output.title, output.summary ?? ""]
  const blocks = (list: import("./types").OutputBlock[]) =>
    list.forEach((b) => {
      if ("text" in b && typeof b.text === "string") parts.push(b.text)
      if (b.type === "bullets") b.items.forEach((i) => parts.push(i.text))
      if (b.type === "image" && b.caption) parts.push(b.caption)
    })
  if (output.format === "report") output.body.sections.forEach((s) => (parts.push(s.heading), blocks(s.blocks)))
  if (output.format === "document") blocks(output.body.blocks)
  if (output.format === "timeline") output.body.items.forEach((i) => parts.push(i.title, i.text ?? ""))
  if (output.format === "list") output.body.items.forEach((i) => parts.push(i.text, i.note ?? ""))
  if (output.format === "gallery") output.body.items.forEach((i) => parts.push(i.caption ?? ""))
  return parts.join(" ")
}
const searchText = (o: Out) => `${bodyText(o.output)} ${o.experience.name}`
export {formatLabel, HOUR}
