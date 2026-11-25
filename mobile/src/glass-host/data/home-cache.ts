/** Last successful Home display; never a source of running Activities. */
import {useSyncExternalStore} from "react"
import {createMMKV} from "react-native-mmkv"

import {onSessionChange} from "./account"
import {ApiError} from "./api"
import {captureDisplayContext, type DisplayContext} from "./installed-display"
import {subscribeHubSource} from "./source"
import {useQuery, type Query} from "./store"
import type {Home} from "./types"

const storage = createMMKV({id: "aios.glass.home-display"})
const listeners = new Set<() => void>()
const requests = new Map<string, number>()
let generation = 0
const changed = () => {generation++; listeners.forEach(listener => listener())}
onSessionChange(changed)
subscribeHubSource(changed)

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const text = (value: unknown): value is string => typeof value === "string"

function snapshot(value: unknown): Home | undefined {
  if (!object(value) || value.schema_version !== "v1alpha" || !object(value.needs_you) ||
    !finite(value.needs_you.count) || !Array.isArray(value.needs_you.items) || !Array.isArray(value.guarding)) return
  const items: Home["needs_you"]["items"] = []
  for (const item of value.needs_you.items) {
    if (!object(item) || !text(item.item_id) || !text(item.experience_name) || !text(item.question) || !finite(item.created_at)) return
    items.push({item_id: item.item_id, experience_name: item.experience_name, question: item.question, created_at: item.created_at,
      ...(text(item.kind_label) ? {kind_label: item.kind_label} : {})})
  }
  const guarding: Home["guarding"] = []
  for (const row of value.guarding) {
    if (!object(row) || !text(row.slug) || !text(row.name) || (row.mode !== "guardian" && row.mode !== "realtime") ||
      (row.state !== "installed" && row.state !== "enabled" && row.state !== "running")) return
    guarding.push({slug: row.slug, name: row.name, mode: row.mode, state: row.state,
      ...(text(row.icon_url) ? {icon_url: row.icon_url} : {}),
      ...(text(row.trigger_summary) ? {trigger_summary: row.trigger_summary} : {}),
      ...(text(row.status_line) ? {status_line: row.status_line} : {}),
      ...(row.needs === "permission" || row.needs === "capability" || row.needs === "glasses" ? {needs: row.needs} : {})})
  }
  const recent: NonNullable<Home["recent"]> = []
  if (value.recent !== undefined && !Array.isArray(value.recent)) return
  for (const row of value.recent ?? []) {
    if (!object(row) || !text(row.text) || !text(row.experience_name) || !finite(row.at)) return
    recent.push({text: row.text, experience_name: row.experience_name, at: row.at,
      ...(text(row.output_id) ? {output_id: row.output_id} : {})})
  }
  // The device card already reads the live device source. Do not restore an old
  // connection or a previous Activity from disk as if it were current.
  return {schema_version: "v1alpha", device: {state: "none"}, needs_you: {count: value.needs_you.count, items},
    happening: [], guarding, recent}
}
const storageKey = (scope: string) => `snapshot.v1:${scope}`
const current = (context: DisplayContext) => {
  const now = captureDisplayContext()
  return context.scope === now.scope && context.epoch === now.epoch && context.source === now.source
}
function read(context: DisplayContext): Home | undefined {
  if (!context.scope) return
  try {
    const saved: unknown = JSON.parse(storage.getString(storageKey(context.scope)) ?? "null")
    return object(saved) && saved.version === 1 ? snapshot(saved.home) : undefined
  } catch {return undefined}
}
function write(context: DisplayContext, home: Home) {
  if (!context.scope || !current(context)) return
  const saved = snapshot(home)
  if (!saved) return
  try {storage.set(storageKey(context.scope), JSON.stringify({version: 1, home: saved}))} catch {}
}

type Envelope = {context: DisplayContext; value: Home}
export type HomeDisplayQuery = Query<Home> & {cached: boolean}

export function useHomeDisplay(): HomeDisplayQuery {
  useSyncExternalStore(listener => {listeners.add(listener); return () => {listeners.delete(listener)}}, () => generation, () => generation)
  const context = captureDisplayContext()
  const key = `home-display:${JSON.stringify([context.scope, context.epoch])}`
  const query = useQuery<Envelope>(key, async source => {
    if (!current(context) || source !== context.source) throw new ApiError("显示资料已切换", "server")
    const request = (requests.get(key) ?? 0) + 1
    requests.set(key, request)
    const value = await source.api.home()
    if (!current(context)) throw new ApiError("显示资料已切换", "server")
    if (requests.get(key) === request) write(context, value)
    return {context, value}
  })
  const live = query.data && current(query.data.context) ? query.data.value : undefined
  const blocked = query.error?.status === 401 || query.error?.code === "not_found"
  const data = blocked ? undefined : query.error || live === undefined ? read(context) : live
  return {...query, data, cached: data !== undefined && (query.error !== undefined || live === undefined)}
}
