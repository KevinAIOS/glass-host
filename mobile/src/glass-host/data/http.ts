import type {TaskDelivery, TaskDetail, TaskFileRequest, TaskSummary} from "./tasks"
import {ApiError, type HubApi} from "./api"
import {errorCodeOf, InstallLinkError, type RedeemResult} from "./install-link"
import {lanFetch} from "./lan-fetch"
import {withoutAssistant} from "../assistant-experience"
import type {
  OutputFallbackChoice,
  ActionResult,
  Answer,
  AssetsPage,
  Consent,
  ConsentChange,
  DeveloperPage,
  ExperienceDetail,
  Feedback,
  HeldOutput,
  Home,
  InboxItem,
  MarketDetail,
  MarketPage,
  CallNameResult,
  Me,
  MyExperiences,
  OutputFormat,
  PermissionChange,
  PermissionRow,
  PermissionUsage,
  PrivacyPage,
  PrivacySummary,
  Reader,
  Story,
  UserSettings,
  AssistantSettings,
} from "./types"

type Query = Record<string, string | number | boolean | undefined>
type RequestOptions = {
  query?: Query
  body?: unknown
  action?: boolean
  /** A refusal whose body the caller wants to read (e.g. an error code) instead of the generic message. */
  refused?: (status: number, body: unknown) => Error | undefined
}
/** One product of kind "app" in the platform catalog. */
export type CatalogApp = {
  slug: string
  name: string
  summary: string
  description?: string
  categories?: string[]
  installed?: boolean
  icon_url?: string | null
  package_name?: string | null
  source?: string
  dependencies?: string[]
  permission_details?: {name: string; description: string}[]
}
const enc = encodeURIComponent
const REQUEST_TIMEOUT_MS = 12_000

/**
 * HttpPhoneApi: the real backend. Phone routes live under /api/v1/phone
 * (contracts/phone/v1alpha/routes.json); install / uninstall / categories use the
 * existing /api/v1/platform endpoints, which the contract keeps unchanged.
 * Auth is the signed-in user's Bearer session.
 */
export class HttpPhoneApi implements HubApi {
  constructor(
    private baseUrl: string,
    private token: () => string | undefined | Promise<string | undefined> = () => undefined,
    // Just the call signature: `typeof fetch` also carries bun's `preconnect`,
    // which nothing here provides and nothing here needs.
    private fetcher: (...args: Parameters<typeof fetch>) => Promise<Response> = lanFetch,
  ) {}

  private async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ) {
    const url = new URL(path, this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`)
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value !== undefined && value !== "" && value !== false) url.searchParams.set(key, String(value))
    const token = await this.token()
    let response: Response
    // A backend that never answers (VPN swallowing the LAN address, wrong IP)
    // must fail out loud, not leave the screen waiting forever.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
    try {
      response = await this.fetcher(url.toString(), {
        method,
        signal: abort.signal,
        headers: {
          Accept: "application/json",
          ...(options.body !== undefined ? {"Content-Type": "application/json"} : {}),
          ...(token ? {Authorization: `Bearer ${token}`} : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      })
    } catch {
      throw new ApiError(abort.signal.aborted ? `连不上后端（${REQUEST_TIMEOUT_MS / 1000} 秒没响应）` : "连不上网", "offline")
    } finally {
      clearTimeout(timer)
    }
    // 422 carries an ActionResult with error.path for action routes.
    if (options.action && (response.ok || response.status === 422)) return (await response.json()) as T
    if (options.action) {
      const payload = (await response.json().catch(() => null)) as {ok?: boolean; error?: {message?: unknown}} | null
      if (payload?.ok === false && typeof payload.error?.message === "string") return payload as T
    }
    if (!response.ok && options.refused) {
      const refused = options.refused(response.status, await response.json().catch(() => null))
      if (refused) throw refused
    }
    if (response.status === 404) throw new ApiError("没有找到", "not_found", 404)
    if (response.status === 401) throw new ApiError("请先登录", "server", 401)
    if (!response.ok) throw new ApiError(`服务出错了（${response.status}）`, "server", response.status)
    return (await response.json()) as T
  }
  private phone<T>(method: string, path: string, options?: RequestOptions) {
    return this.request<T>(method, `api/v1/phone${path}`, options)
  }
  private action(method: string, path: string, options?: {query?: Query; body?: unknown}) {
    return this.phone<ActionResult>(method, path, {...options, action: true})
  }

  // 可乐's running Activity is not an installed Experience: its card comes from its Experience Activity (Home).
  home = () => this.phone<Home>("GET", "/home").then(expectVersion).then((home) => ({...home, happening: withoutAssistant(home.happening)}))
  experiences = () => this.phone<MyExperiences>("GET", "/experiences").then(expectVersion)
  experience = (slug: string) => this.phone<ExperienceDetail>("GET", `/experiences/${enc(slug)}`).then(expectVersion)
  setEnabled = (slug: string, enabled: boolean, confirmed?: boolean) =>
    this.action("POST", `/experiences/${enc(slug)}/enabled`, {body: {schema_version: "v1alpha", enabled}, query: {confirmed}})
  setOutputFallback = (slug: string, choice: OutputFallbackChoice) =>
    this.action("POST", `/experiences/${enc(slug)}/output-fallback`, {body: {choice}})
  stop = (slug: string, confirmed?: boolean) => this.action("POST", `/experiences/${enc(slug)}/stop`, {query: {confirmed}})
  setPermission = (slug: string, permission: string, state: PermissionChange["state"], confirmed?: boolean) =>
    this.action("POST", `/experiences/${enc(slug)}/permissions/${enc(permission)}`, {
      body: {schema_version: "v1alpha", state},
      query: {confirmed},
    })
  permissions = (slug: string) => this.phone<PermissionRow[]>("GET", `/experiences/${enc(slug)}/permissions`)
  permissionUsage = (slug: string, limit?: number) =>
    this.phone<PermissionUsage[]>("GET", `/experiences/${enc(slug)}/permission-usage`, {query: {limit}})
  consents = (slug: string) => this.phone<Consent[]>("GET", `/experiences/${enc(slug)}/consents`)
  setConsent = (slug: string, change: ConsentChange) => this.action("POST", `/experiences/${enc(slug)}/consents`, {body: change})
  inbox = (state?: InboxItem["state"]) => this.phone<InboxItem[]>("GET", "/inbox", {query: {state}})
  answer = (itemId: string, answer: Answer) => this.action("POST", `/inbox/${enc(itemId)}/answer`, {body: answer})
  market = (query: {category?: string; q?: string; cursor?: string} = {}) =>
    this.phone<MarketPage>("GET", "/market", {query}).then(expectVersion)
  story = (storyId: string) => this.phone<Story>("GET", `/market/stories/${enc(storyId)}`).then(expectVersion)
  marketDetail = (slug: string) => this.phone<MarketDetail>("GET", `/market/${enc(slug)}`).then(expectVersion)
  privacy = () => this.phone<PrivacyPage>("GET", "/privacy").then(expectVersion)
  developer = (developerId: string) => this.phone<DeveloperPage>("GET", `/developers/${enc(developerId)}`).then(expectVersion)
  assets = (query: {format?: OutputFormat; experience?: string; q?: string; cursor?: string} = {}) =>
    this.phone<AssetsPage>("GET", "/assets", {query}).then(expectVersion)
  asset = (outputId: string) => this.phone<Reader>("GET", `/assets/${enc(outputId)}`).then(expectVersion)
  deleteAsset = (outputId: string, confirmed?: boolean) => this.action("DELETE", `/assets/${enc(outputId)}`, {query: {confirmed}})
  tasks = () => this.phone<{tasks: TaskSummary[]}>("GET", "/tasks")
  taskDeliveries = () => this.phone<{deliveries: TaskDelivery[]}>("GET", "/tasks/deliveries")
  task = (taskId: string) => this.phone<TaskDetail>("GET", `/tasks/${enc(taskId)}`)
  deleteTask = (taskId: string, confirmed?: boolean) => this.action("DELETE", `/tasks/${enc(taskId)}`, {query: {confirmed}})
  taskFileRequest = async (itemId: string): Promise<TaskFileRequest> => {
    const token = await this.token()
    const url = new URL(`api/v1/phone/task-files/${enc(itemId)}`, this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`)
    return {url: url.toString(), headers: token ? {Authorization: `Bearer ${token}`} : {}}
  }
  interruptSettings = () => this.phone<UserSettings>("GET", "/settings/interrupt").then(expectVersion)
  saveInterruptSettings = (settings: UserSettings) => this.action("PUT", "/settings/interrupt", {body: settings})
  held = (limit?: number) => this.phone<HeldOutput[]>("GET", "/interrupt/held", {query: {limit}})
  feedback = (feedback: Feedback) => this.action("POST", "/interrupt/feedback", {body: feedback})

  // Existing platform endpoints (kept unchanged by the contract).
  install = (productId: string) =>
    // The platform route validates a body (InstallationCommand); an empty POST is a 422.
    this.request<unknown>("POST", `api/v1/platform/products/${enc(productId)}/install`, {body: {enabled: true}}).then((): ActionResult => ({ok: true}))
  // 卸载 goes through the phone side: the backend asks for confirmation, stops a
  // running activity and only then removes the installation and its grants.
  uninstall = (slug: string, confirmed?: boolean) => this.action("POST", `/experiences/${enc(slug)}/uninstall`, {query: {confirmed}})
  /** 安装测试版: Console's install link (hub-core console/ship.py). Refusals keep their code for the Chinese copy. */
  redeemInstallLink = (token: string) =>
    this.phone<RedeemResult>("POST", `/install-links/${enc(token)}/redeem`, {
      refused: (status, body) => new InstallLinkError(errorCodeOf(body) ?? `HTTP_${status}`, status),
    })
  me = () => this.phone<Me>("GET", "/auth/me")
  setCallName = (name: string) => this.phone<CallNameResult>("POST", "/auth/me/name", {body: {name}, action: true})
  privacySummary = () => this.phone<PrivacySummary>("GET", "/privacy/summary").then(expectVersion)
  assistantSettings = () => this.phone<AssistantSettings>("GET", "/settings/assistant").then(expectVersion)
  saveAssistantSettings = (packageId: string | null) =>
    this.phone<AssistantSettings>("PUT", "/settings/assistant", {body: {package_id: packageId}}).then(expectVersion)
  /** A product's icon_url is relative to the backend (/product-icons/<slug>.png); make it fetchable from the phone. */
  iconUrl = (value?: string | null): string | undefined => {
    if (!value) return undefined
    if (/^https?:\/\//.test(value)) return value
    return new URL(value, this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`).toString()
  }
  /** The miniapps that ship with AIOS (platform catalog, kind=app). */
  apps = () =>
    this.request<{products: CatalogApp[]}>("GET", "api/v1/platform/catalog", {query: {kind: "app"}}).then(
      (body) => body.products ?? [],
    )
  categories = () =>
    this.request<{categories?: (string | {name: string})[]} | string[]>("GET", "api/v1/platform/catalog/categories").then((body) =>
      Array.isArray(body) ? body : (body.categories ?? []).map((c) => typeof c === "string" ? c : c.name),
    )
}

/** Narrow external data at the boundary: every phone read model carries schema_version v1alpha. */
function expectVersion<T>(value: T): T {
  if (!value || typeof value !== "object" || (value as {schema_version?: unknown}).schema_version !== "v1alpha")
    throw new ApiError("服务返回的数据格式不对", "invalid")
  return value
}
