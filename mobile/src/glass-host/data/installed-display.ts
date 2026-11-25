/** Last confirmed installation information for screens; never an execution source. */
import {useSyncExternalStore} from "react"
import {createMMKV} from "react-native-mmkv"

import {localIdentity} from "../local-service-bridge"
import {currentSession, onSessionChange} from "./account"
import {ApiError} from "./api"
import {hubSource, subscribeHubSource, type HubSource} from "./source"
import {useQuery, type Query} from "./store"
import type {ExperienceDetail, ExperienceRow, MarketCard, MyExperiences, PermissionRow, PrivacySummary} from "./types"

const storage = createMMKV({id: "aios.glass.installed-display"})
const listeners = new Set<() => void>()
let generation = {epoch: 0, revision: 0}
const notify = () => listeners.forEach(listener => listener())
const nextAccount = () => {
  generation = {epoch: generation.epoch + 1, revision: generation.revision + 1}
  notify()
}
onSessionChange(nextAccount)
subscribeHubSource(nextAccount)

export type DisplayContext = Readonly<{
  scope: string | null
  epoch: number
  revision: number
  source: HubSource
}>
export type InstalledQuery<T> = Query<T> & {cached: boolean}
type Snapshot = {
  version: 1
  experiences?: unknown
  details?: Record<string, unknown>
  permissions?: Record<string, unknown>
  privacy?: unknown
}
type Envelope<T> = {context: DisplayContext; value: T}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string")
const states = new Set(["allowed", "while_running", "this_time", "not_allowed", "never_requested"])

function backendAddress(source: HubSource): string | null {
  if (source.config.kind !== "http") return null
  try {
    const url = new URL(source.config.baseUrl)
    if (!/^https?:$/.test(url.protocol)) return null
    url.hash = ""
    url.search = ""
    return url.toString().replace(/\/+$/, "")
  } catch {
    return null
  }
}
/** Capture before sending a mutation: its reply may belong to a previous account. */
export function captureDisplayContext(): DisplayContext {
  const source = hubSource()
  const backend = backendAddress(source)
  const user = currentSession()?.userId
  const scope = backend && user ? JSON.stringify([backend, user, localIdentity.get()]) : null
  return {scope, ...generation, source}
}
const current = (context: DisplayContext) => {
  const now = captureDisplayContext()
  return context.scope === now.scope && context.epoch === now.epoch && context.revision === now.revision && context.source === now.source
}
const sameAccount = (context: DisplayContext) => {
  const now = captureDisplayContext()
  return context.scope === now.scope && context.epoch === now.epoch && context.source === now.source
}
const storageKey = (scope: string) => `snapshot.v1:${scope}`
function read(context: DisplayContext): Snapshot {
  if (!context.scope) return {version: 1}
  try {
    const raw: unknown = JSON.parse(storage.getString(storageKey(context.scope)) ?? "null")
    if (!object(raw) || raw.version !== 1) return {version: 1}
    return {
      version: 1, experiences: raw.experiences, privacy: raw.privacy,
      details: object(raw.details) ? raw.details : undefined,
      permissions: object(raw.permissions) ? raw.permissions : undefined,
    }
  } catch {
    return {version: 1}
  }
}
function write(context: DisplayContext, snapshot: Snapshot) {
  if (!context.scope || !current(context)) return
  try {storage.set(storageKey(context.scope), JSON.stringify(snapshot))} catch {}
}

function permissions(value: unknown): PermissionRow[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: PermissionRow[] = []
  for (const p of value) {
    if (!object(p) || typeof p.permission !== "string" || typeof p.name !== "string" ||
      typeof p.purpose !== "string" || typeof p.state !== "string" || !states.has(p.state)) return undefined
    result.push({permission: p.permission, name: p.name, purpose: p.purpose, state: p.state as PermissionRow["state"],
      ...(typeof p.last_used_at === "number" && Number.isFinite(p.last_used_at) ? {last_used_at: p.last_used_at} : {})})
  }
  return result
}
function row(value: unknown): ExperienceRow | undefined {
  if (!object(value) || typeof value.slug !== "string" || !value.slug || typeof value.name !== "string" ||
    (value.mode !== "guardian" && value.mode !== "realtime")) return undefined
  return {slug: value.slug, name: value.name, mode: value.mode, state: "installed",
    ...(typeof value.icon_url === "string" ? {icon_url: value.icon_url} : {}),
    ...(typeof value.trigger_summary === "string" ? {trigger_summary: value.trigger_summary} : {})}
}
function catalog(value: unknown): MyExperiences | undefined {
  if (!object(value) || value.schema_version !== "v1alpha" || !Array.isArray(value.realtime) || !Array.isArray(value.guardian)) return undefined
  const realtime = value.realtime.map(row), guardian = value.guardian.map(row)
  if (realtime.some(item => !item || item.mode !== "realtime") || guardian.some(item => !item || item.mode !== "guardian")) return undefined
  return {schema_version: "v1alpha", realtime: realtime as ExperienceRow[], guardian: guardian as ExperienceRow[]}
}
function detail(value: unknown): ExperienceDetail | undefined {
  const base = row(value)
  if (!base || !object(value) || value.schema_version !== "v1alpha" || typeof value.description !== "string" ||
    !object(value.developer) || typeof value.developer.developer_id !== "string" || typeof value.developer.name !== "string" ||
    !strings(value.reminders)) return undefined
  const grants = permissions(value.permissions)
  if (!grants) return undefined
  const result: ExperienceDetail = {
    schema_version: "v1alpha", slug: base.slug, name: base.name, mode: base.mode, state: "installed",
    developer: {developer_id: value.developer.developer_id, name: value.developer.name},
    description: value.description, reminders: value.reminders, permissions: grants, outputs: [],
  }
  if (strings(value.categories)) result.categories = value.categories
  if (strings(value.wakes_when)) result.wakes_when = value.wakes_when
  if (typeof value.shares_with_developer === "boolean") result.shares_with_developer = value.shares_with_developer
  const fallback = value.when_no_display
  if (object(fallback) && Array.isArray(fallback.options) && fallback.options.length >= 2 && fallback.options.length <= 3 &&
    fallback.options.every(option => option === "voice" || option === "phone_notification" || option === "hold")) {
    const options = fallback.options as NonNullable<ExperienceDetail["when_no_display"]>["options"]
    result.when_no_display = {options}
    if ((fallback.choice === "voice" || fallback.choice === "phone_notification" || fallback.choice === "hold") && options.includes(fallback.choice))
      result.when_no_display.choice = fallback.choice
  }
  return result
}
function privacy(value: unknown): PrivacySummary | undefined {
  if (!object(value) || value.schema_version !== "v1alpha" || !Array.isArray(value.items)) return undefined
  const items: PrivacySummary["items"] = []
  for (const item of value.items) {
    if (!object(item) || typeof item.slug !== "string" || typeof item.name !== "string" ||
      (item.kind !== "experience" && item.kind !== "app") || !Array.isArray(item.permissions)) return undefined
    const grants: PrivacySummary["items"][number]["permissions"] = []
    for (const p of item.permissions) {
      if (!object(p) || typeof p.permission !== "string" || typeof p.name !== "string" || typeof p.state !== "string" || !states.has(p.state)) return undefined
      grants.push({permission: p.permission, name: p.name, state: p.state,
        ...(typeof p.last_used_at === "number" && Number.isFinite(p.last_used_at) ? {last_used_at: p.last_used_at} : {})})
    }
    items.push({slug: item.slug, name: item.name, kind: item.kind, permissions: grants})
  }
  return {schema_version: "v1alpha", items}
}
function prune(snapshot: Snapshot, slugs: Set<string>) {
  for (const values of [snapshot.details, snapshot.permissions])
    if (values) for (const slug of Object.keys(values)) if (!slugs.has(slug)) delete values[slug]
  const summary = privacy(snapshot.privacy)
  if (summary) snapshot.privacy = {...summary, items: summary.items.filter(item => item.kind !== "experience" || slugs.has(item.slug))}
}
function removeSlug(context: DisplayContext, slug: string): boolean {
  const snapshot = read(context), mine = catalog(snapshot.experiences)
  const summary = privacy(snapshot.privacy)
  const existed = !!mine && [...mine.realtime, ...mine.guardian].some(item => item.slug === slug) ||
    !!snapshot.details && Object.hasOwn(snapshot.details, slug) || !!snapshot.permissions && Object.hasOwn(snapshot.permissions, slug) ||
    !!summary?.items.some(item => item.kind === "experience" && item.slug === slug)
  if (mine) {
    snapshot.experiences = {...mine, realtime: mine.realtime.filter(item => item.slug !== slug), guardian: mine.guardian.filter(item => item.slug !== slug)}
  }
  if (snapshot.details) delete snapshot.details[slug]
  if (snapshot.permissions) delete snapshot.permissions[slug]
  if (summary) snapshot.privacy = {...summary, items: summary.items.filter(item => item.kind !== "experience" || item.slug !== slug)}
  write(context, snapshot)
  return existed
}
function revise() {
  generation = {...generation, revision: generation.revision + 1}
  notify()
}
const hydrating = new Set<string>()
/** Existing detail endpoint also contains grants; fill only missing display records. */
async function fillMissingDetails(context: DisplayContext, slugs: string[]) {
  for (const slug of slugs) {
    if (!context.scope || !current(context)) return
    const key = JSON.stringify([context.scope, context.epoch, context.revision, slug])
    if (detail(read(context).details?.[slug]) || hydrating.has(key)) continue
    hydrating.add(key)
    try {
      const value = detail(await context.source.api.experience(slug))
      if (!current(context) || !value || value.slug !== slug) continue
      const snapshot = read(context), mine = catalog(snapshot.experiences)
      if (mine && ![...mine.realtime, ...mine.guardian].some(item => item.slug === slug)) continue
      snapshot.details = {...snapshot.details, [slug]: value}
      snapshot.permissions = {...snapshot.permissions, [slug]: value.permissions}
      write(context, snapshot)
      generation = {...generation}
      notify()
    } catch {
      // Missing/offline details do not erase the successfully read directory.
    } finally {
      hydrating.delete(key)
    }
  }
}
/** A successful server acknowledgement updates display records only. */
export function confirmDisplayInstall(context: DisplayContext, card: Pick<MarketCard, "slug" | "name" | "mode" | "icon_url">): boolean {
  if (!context.scope || !sameAccount(context)) return false
  context = captureDisplayContext()
  const installed = row(card)
  if (!installed) return false
  const snapshot = read(context)
  const mine = catalog(snapshot.experiences) ?? {schema_version: "v1alpha" as const, realtime: [], guardian: []}
  const next = {...mine, realtime: mine.realtime.filter(item => item.slug !== installed.slug), guardian: mine.guardian.filter(item => item.slug !== installed.slug)}
  next[installed.mode].push(installed)
  snapshot.experiences = next
  write(context, snapshot)
  revise()
  void fillMissingDetails(captureDisplayContext(), [installed.slug])
  return true
}
export function confirmDisplayUninstall(context: DisplayContext, slug: string): boolean {
  if (!context.scope || !sameAccount(context)) return false
  context = captureDisplayContext()
  removeSlug(context, slug)
  revise()
  return true
}
export function confirmDisplayPermission(context: DisplayContext, slug: string, permission: string, state: PermissionRow["state"]): boolean {
  if (!context.scope || !sameAccount(context) || !states.has(state)) return false
  context = captureDisplayContext()
  const snapshot = read(context)
  const update = (rows: PermissionRow[]) => rows.map(p => p.permission === permission ? {...p, state} : p)
  const grants = permissions(snapshot.permissions?.[slug])
  if (grants) snapshot.permissions = {...snapshot.permissions, [slug]: update(grants)}
  const d = detail(snapshot.details?.[slug])
  if (d) snapshot.details = {...snapshot.details, [slug]: {...d, permissions: update(d.permissions)}}
  const summary = privacy(snapshot.privacy)
  if (summary) snapshot.privacy = {...summary, items: summary.items.map(item => item.kind === "experience" && item.slug === slug
    ? {...item, permissions: item.permissions.map(p => p.permission === permission ? {...p, state} : p)} : item)}
  write(context, snapshot)
  revise()
  if (!d) void fillMissingDetails(captureDisplayContext(), [slug])
  return true
}

function useInstalledQuery<T>(kind: string, slug: string | undefined, fetch: (source: HubSource) => Promise<T>,
  cachedValue: (snapshot: Snapshot) => T | undefined, save: (snapshot: Snapshot, data: T, context: DisplayContext) => void | boolean): InstalledQuery<T> {
  useSyncExternalStore(listener => {listeners.add(listener); return () => {listeners.delete(listener)}}, () => generation, () => generation)
  const context = captureDisplayContext()
  // The execution-facing "experiences" query deliberately remains separate.
  const key = `installed-display:${JSON.stringify([context.scope, context.epoch, context.revision, kind, slug])}`
  const query = useQuery<Envelope<T>>(key, async source => {
    if (!current(context) || source !== context.source) throw new ApiError("显示资料已切换", "server")
    try {
      const data = await fetch(source)
      if (!current(context)) throw new ApiError("显示资料已切换", "server")
      const snapshot = read(context)
      const removed = save(snapshot, data, context)
      write(context, snapshot)
      if (removed) revise()
      return {context, value: data}
    } catch (error) {
      if (current(context) && slug && error instanceof ApiError && error.code === "not_found" && removeSlug(context, slug)) revise()
      throw error
    }
  })
  const live = query.data && current(query.data.context) ? query.data.value : undefined
  const blocked = query.error?.status === 401 || query.error?.code === "not_found"
  // Even a previously successful in-memory answer loses its live status on error.
  const fallback = !blocked && context.scope ? cachedValue(read(context)) : undefined
  const data = blocked ? undefined : query.error || live === undefined ? fallback : live
  return {data, error: query.error, loading: query.loading, reload: query.reload, cached: data !== undefined && (query.error !== undefined || live === undefined)}
}

export const useInstalledExperiences = () => useInstalledQuery("experiences", undefined, s => s.api.experiences(),
  snapshot => catalog(snapshot.experiences), (snapshot, data, context) => {
    const mine = catalog(data)
    if (!mine) return
    const slugs = new Set([...mine.realtime, ...mine.guardian].map(item => item.slug))
    const before = catalog(snapshot.experiences)
    const removed = [...(before?.realtime ?? []), ...(before?.guardian ?? [])].some(item => !slugs.has(item.slug)) ||
      [...Object.keys(snapshot.details ?? {}), ...Object.keys(snapshot.permissions ?? {})].some(slug => !slugs.has(slug))
    snapshot.experiences = mine
    prune(snapshot, slugs)
    // Start after this query has stored the authoritative directory.
    queueMicrotask(() => {void fillMissingDetails(context, [...mine.realtime, ...mine.guardian].map(item => item.slug))})
    return removed
  })
export const useInstalledDetail = (slug: string) => useInstalledQuery("detail", slug, s => s.api.experience(slug),
  snapshot => detail(snapshot.details?.[slug]), (snapshot, data) => {
    const d = detail(data)
    if (!d || d.slug !== slug) return
    snapshot.details = {...snapshot.details, [slug]: d}
    snapshot.permissions = {...snapshot.permissions, [slug]: d.permissions}
  })
export const useInstalledPermissions = (slug: string) => useInstalledQuery("permissions", slug, s => s.api.permissions(slug),
  snapshot => permissions(snapshot.permissions?.[slug]), (snapshot, data) => {
    const grants = permissions(data)
    if (!grants) return
    snapshot.permissions = {...snapshot.permissions, [slug]: grants}
    const d = detail(snapshot.details?.[slug])
    if (d) snapshot.details = {...snapshot.details, [slug]: {...d, permissions: grants}}
  })
export const useInstalledPrivacySummary = () => useInstalledQuery("privacy-summary", undefined, s => s.extras.privacySummary(),
  snapshot => privacy(snapshot.privacy), (snapshot, data) => {
    snapshot.privacy = privacy(data)
  })
