/**
 * A small query cache for the Hub screens: each screen asks for data by key,
 * gets the cached value right away and a refresh in the background. After a
 * mutation, `invalidate()` refetches every query that is on screen, so the home
 * page, 我的 Experience and the detail page stay in step.
 */
import {useCallback, useEffect, useReducer} from "react"
import type {ActionResult} from "./types"
import {ApiError} from "./api"
import {hubSource, subscribeHubSource, type HubSource} from "./source"

type Slot = {data?: unknown; error?: ApiError; loading: boolean; fetch?: () => Promise<unknown>; subs: Set<() => void>; gen: number; retry?: ReturnType<typeof setTimeout>}
const slots = new Map<string, Slot>()
const slot = (key: string) => {
  let s = slots.get(key)
  if (!s) slots.set(key, (s = {loading: false, subs: new Set(), gen: 0}))
  return s
}
const notify = (s: Slot) => s.subs.forEach((fn) => fn())

async function load(key: string) {
  const s = slot(key)
  if (!s.fetch) return
  if (s.retry) clearTimeout(s.retry)
  s.retry = undefined
  const gen = ++s.gen
  s.loading = true
  notify(s)
  try {
    const data = await s.fetch()
    if (gen !== s.gen) return
    s.data = data
    s.error = undefined
  } catch (error) {
    if (gen !== s.gen) return
    s.error = error instanceof ApiError ? error : new ApiError(String((error as Error)?.message ?? error), "server")
    if (s.error.code === "offline" && s.subs.size)
      s.retry = setTimeout(() => {
        s.retry = undefined
        if (s.subs.size) void load(key)
      }, 5000)
  } finally {
    if (gen === s.gen) {
      s.loading = false
      notify(s)
    }
  }
}

export type Query<T> = {data: T | undefined; error: ApiError | undefined; loading: boolean; reload(): Promise<void>}
/** `key` must change whenever the request changes (e.g. `market:${category}:${q}`). */
export function useQuery<T>(key: string | null, fetch: (source: HubSource) => Promise<T>): Query<T> {
  const [, rerender] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!key) return
    const s = slot(key)
    s.fetch = () => fetch(hubSource())
    s.subs.add(rerender)
    if (s.data === undefined || !s.loading) void load(key)
    return () => {
      s.subs.delete(rerender)
      if (!s.subs.size && s.retry) {
        clearTimeout(s.retry)
        s.retry = undefined
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const s = key ? slot(key) : undefined
  const reload = useCallback(() => (key ? load(key) : Promise.resolve()), [key])
  return {data: s?.data as T | undefined, error: s?.error, loading: !!s?.loading, reload}
}

/** Refetch the queries on screen; drop the rest so they load fresh next time. */
export function invalidate() {
  for (const [key, s] of slots) {
    if (s.subs.size) void load(key)
    else {
      if (s.retry) clearTimeout(s.retry)
      slots.delete(key)
    }
  }
}
subscribeHubSource(() => {
  for (const s of slots.values()) {
    s.data = undefined
    s.error = undefined
  }
  invalidate()
})
/** Tests: forget everything. */
export function resetQueries() {
  for (const s of slots.values()) if (s.retry) clearTimeout(s.retry)
  slots.clear()
}

/**
 * Runs an action that the backend may want confirmed: when the result carries
 * `needs_confirm`, `confirm` shows the centered alert and the call is retried
 * with confirmed=true. Returns true when the action went through.
 */
export async function runAction(
  call: (confirmed: boolean) => Promise<ActionResult>,
  ui: {
    confirm(spec: {title: string; message: string; action_label: string}): Promise<boolean>
    fail(message: string): void
  },
): Promise<boolean> {
  try {
    let result = await call(false)
    if (!result.ok && "needs_confirm" in result) {
      if (!(await ui.confirm(result.needs_confirm))) return false
      result = await call(true)
    }
    if (!result.ok) {
      ui.fail("error" in result ? result.error.message : "没有成功，再试一次")
      return false
    }
    invalidate()
    return true
  } catch (error) {
    ui.fail(error instanceof ApiError && error.code === "offline" ? "连不上网，稍后再试" : "没有成功，再试一次")
    return false
  }
}
