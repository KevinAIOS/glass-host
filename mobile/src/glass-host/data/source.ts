/**
 * Where the screens get their data. The real backend is the default; fake
 * data (contract fixtures + design content) exists only for walking the
 * design without a backend and is reached from 账号 → 开发者.
 *
 *   EXPO_PUBLIC_AIOS_PHONE_API=https://host:port    the real /api/v1/phone backend (build-time default)
 *   EXPO_PUBLIC_AIOS_PHONE_API=fake                 fake data
 *
 * A URL typed on the 开发者 page is kept for this build's backend. A new
 * build-time backend invalidates an older developer override.
 */
import {useSyncExternalStore} from "react"
import {createMMKV} from "react-native-mmkv"
import {ApiError, type HubApi} from "./api"
import {fakeDataAllowed} from "./dev-flags"
import {FakePhoneApi, type Scenario} from "./fake"
import {marketRuntimeRows} from "./format"
import {HttpPhoneApi, type CatalogApp} from "./http"
import {canUninstall, listLocalApps, mergeLocalApps, uninstallLocal} from "./local-apps"
import * as seed from "./seed"
import {accountView, type AccountView} from "./call-name"
import type {Home, MarketCard, PrivacySummary, Story} from "./types"

export type SourceConfig = {kind: "fake"; scenario?: Scenario} | {kind: "http"; baseUrl: string}

/**
 * Screens the phone contract does not cover yet (lanes/E-契约问题.md). The fake
 * source serves design content; over HTTP they fall back to what the contract
 * routes can give, or to empty.
 */
export type HubExtras = {
  story(id: string): Promise<Story>
  starters(): Promise<MarketCard[]>
  marketDetail(slug: string): Promise<Awaited<ReturnType<FakePhoneApi["marketDetail"]>> & {runtime?: [string, string][]}>
  recent(home?: Home): Promise<{text: string; meta: string; at: number; outputId?: string}[]>
  apps(): ReturnType<FakePhoneApi["apps"]>
  deleteApp(id: string): Promise<{ok: true}>
  privacy(): ReturnType<FakePhoneApi["privacy"]>
  /** 隐私 · 按 App / Experience 看: what each one was given. */
  privacySummary(): Promise<PrivacySummary>
  account(): Promise<AccountView>
  snippets(q: string): Promise<Record<string, string>>
  /** Display name for an inbox item's Experience slug. */
  experienceName(slug: string): string
  /** Fake only: the Experience asks for a permission the first time it needs it. */
  requestFirstUse?(slug: string, permission: string): void
}
export type HubSource = {config: SourceConfig; api: HubApi; extras: HubExtras; fake?: FakePhoneApi}

/** The Apps tab groups by one category; keep the Market-only ones out of it. */
const APP_SECTIONS = ["办公", "生活", "社交", "学习", "系统"]
const toApp = (app: CatalogApp, iconUrl?: (value?: string | null) => string | undefined) => ({
  id: app.slug,
  iconUrl: iconUrl?.(app.icon_url),
  name: app.name,
  summary: app.summary,
  category:
    app.categories?.find((c) => APP_SECTIONS.includes(c)) ??
    app.categories?.find((c) => c !== "精选") ??
    "生活",
  installed: app.installed !== false,
  packageName: app.package_name ?? undefined,
  source: app.source,
  dependencies: app.dependencies ?? [],
  description: app.description,
  permissions: (app.permission_details ?? []).map((p) => [p.name, p.description] as [string, string]),
})

const USAGE: Record<string, string> = {
  allowed: "允许", while_running: "仅在它工作时", this_time: "只这一次", not_allowed: "不允许",
}
const time = (ms: number) => new Date(ms).toTimeString().slice(0, 5)

/** The backend this Mac serves on the LAN; only reached when neither the build nor the phone says otherwise. */
const FALLBACK_BASE_URL = "http://192.168.0.200:8000"
const prefs = createMMKV({id: "aios.glass.source"})
const URL_KEY = "baseUrl.v1"
const BUILD_URL_KEY = "baseUrl.build.v1"
const isUrl = (value: string) => /^https?:\/\//.test(value)
const buildBaseUrl = () => {
  const value = (process.env.EXPO_PUBLIC_AIOS_PHONE_API ?? "").trim()
  return isUrl(value) ? value : FALLBACK_BASE_URL
}
function savedBaseUrl(buildUrl: string): string | undefined {
  try {
    if (prefs.getString(BUILD_URL_KEY) !== buildUrl) return undefined
    const value = prefs.getString(URL_KEY)
    return value && isUrl(value) ? value : undefined
  } catch {
    return undefined
  }
}
function envConfig(): SourceConfig {
  const value = (process.env.EXPO_PUBLIC_AIOS_PHONE_API ?? "").trim()
  // 打包不带假数据: a release build ignores a fake source, whatever the env says.
  if (value === "fake" && fakeDataAllowed()) return {kind: "fake"}
  const buildUrl = buildBaseUrl()
  return {kind: "http", baseUrl: savedBaseUrl(buildUrl) ?? buildUrl}
}
function build(config: SourceConfig, token?: () => string | undefined): HubSource {
  if (config.kind === "fake" && !fakeDataAllowed()) config = {kind: "http", baseUrl: buildBaseUrl()}
  if (config.kind === "fake") {
    const fake = new FakePhoneApi({scenario: config.scenario, latency: 250})
    return {config, api: fake, fake, extras: fake}
  }
  const api = new HttpPhoneApi(config.baseUrl, token)
  // Local-only fallbacks keep the screens usable until the backend grows these.
  const local = new FakePhoneApi()
  const extras: HubExtras = {
    story: (id) => api.story(id),
    starters: async () => (await api.market()).items.slice(0, 3),
    marketDetail: async (slug) => {
      const detail = await api.marketDetail(slug)
      return {
        card: detail.card,
        description: detail.description,
        runtime: marketRuntimeRows("runtime" in detail ? detail.runtime : undefined),
        keepRate: detail.kept_installed_pct,
        reminders: detail.reminders.map((r) => [r.title, r.detail ?? ""] as [string, string]),
        outputs: detail.outputs.map((o) => [o.title, o.detail ?? ""] as [string, string]),
        permissions: detail.permissions.map((p) => [p.name ?? p.permission, p.purpose] as [string, string]),
        enabled: detail.card.installed,
        deviceName: "",
      }
    },
    recent: async (home) => home?.recent?.map((r) => ({
      text: r.text, meta: r.experience_name ?? "", at: r.at, outputId: r.output_id,
    })) ?? [],
    // The catalog's bundled Apps, plus what the user installed themselves.
    apps: async () => mergeLocalApps((await api.apps()).map((app) => toApp(app, api.iconUrl)), listLocalApps()),
    // Bundled Apps ship inside the binary and cannot go; a third-party App is uninstalled on the phone.
    deleteApp: async (id) => {
      const app = mergeLocalApps([], listLocalApps()).find((a) => a.id === id)
      if (!app || !canUninstall(app)) throw new ApiError("它是随 AIOS 一起装的，删不掉", "invalid")
      await uninstallLocal(app.packageName!)
      return {ok: true as const}
    },
    privacy: async () => (await api.privacy()).capabilities.map((c) => ({
      capability: c.name,
      lastUsed: c.last_used_at ? time(c.last_used_at) : "",
      users: c.users.map((u) => ({
        slug: u.slug ?? "", name: u.name, kind: u.kind === "app" ? "App" : "Experience",
        usage: USAGE[u.state], inUse: undefined,
      })),
    })),
    privacySummary: () => api.privacySummary(),
    // 账号: the phone number and the optional 称呼, both from /auth/me.
    account: async () => {
      const view = accountView(await api.me())
      if (!view) throw new ApiError("请先登录", "server", 401)
      return view
    },
    snippets: async () => ({}),
    experienceName: (slug) => local.experienceName(slug),
  }
  return {config, api, extras}
}

let current: HubSource = build(envConfig())
const listeners = new Set<() => void>()
let tokenGetter: (() => string | undefined) | undefined

export const hubSource = () => current
export function configureHubSource(config: SourceConfig) {
  current = build(config, tokenGetter)
  if (config.kind === "http") {
    try {
      prefs.set(URL_KEY, config.baseUrl)
      prefs.set(BUILD_URL_KEY, buildBaseUrl())
    } catch {
      // Kept for this run only.
    }
  }
  for (const listener of listeners) listener()
}
/** The signed-in session's Bearer token for the HTTP source. */
export function setHubToken(getter: () => string | undefined) {
  tokenGetter = getter
  if (current.config.kind === "http") configureHubSource(current.config)
}
export function subscribeHubSource(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export const useHubSource = () => useSyncExternalStore(subscribeHubSource, hubSource, hubSource)
