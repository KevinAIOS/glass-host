/** Temporary screen feedback only: never persisted or used to start an Experience. */
import {useEffect, useRef, useSyncExternalStore} from "react"
import {captureDisplayContext, type DisplayContext} from "./installed-display"
import type {ExperienceRow} from "./types"

type Toggle = {
  slug: string
  values: Record<string, boolean>
  action(isCurrent: () => boolean, slug: string, value: boolean): Promise<boolean>
  after?(result: {slug: string; value: boolean; previous?: string}): void
  realtime?: boolean
}
type Choice = {
  confirmed: Record<string, boolean>
  desired: Record<string, boolean>
  version: number
  running: boolean
  latest: Toggle
  exclusive: boolean
}
type FeedbackRow = Pick<ExperienceRow, "slug" | "state" | "mode">
type FeedbackView = {mounted: boolean; cached: boolean; rows: FeedbackRow[]}
type Feedback = {context: DisplayContext; choices: Map<string, Choice>; revision: number; listeners: Set<() => void>; views: Set<FeedbackView>}
let feedback: Feedback | undefined
const sameScope = (a: DisplayContext, b: DisplayContext) =>
  a.scope === b.scope && a.epoch === b.epoch && a.source === b.source
const enabled = (row: Pick<ExperienceRow, "state">) => row.state !== "installed"
const equal = (a: Record<string, boolean>, b: Record<string, boolean>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([slug, value]) => b[slug] === value)

/** Keep acknowledged choices until a live refresh agrees; roll back only the failed choice. */
export function useEnabledFeedback(rows: FeedbackRow[], cached: boolean) {
  const context = captureDisplayContext()
  if (!feedback || !sameScope(feedback.context, context))
    feedback = {context, choices: new Map(), revision: 0, listeners: new Set(), views: new Set()}
  const state = feedback
  const realtime = state.choices.get("realtime")
  if (realtime) for (const row of rows)
    if (row.mode === "realtime" && !Object.hasOwn(realtime.confirmed, row.slug)) {
      realtime.confirmed[row.slug] = realtime.exclusive ? false : enabled(row)
      realtime.desired[row.slug] = false
    }
  // List and detail share only these pending switch choices. A navigation must
  // not start a second worker for the same row while its previous request ends.
  useSyncExternalStore(listener => {
    state.listeners.add(listener)
    return () => {state.listeners.delete(listener)}
  }, () => state.revision, () => state.revision)
  const view = useRef<FeedbackView>({mounted: true, cached, rows})
  view.current.cached = cached
  view.current.rows = rows
  // Leaving a screen must not discard a choice it already accepted. Account or
  // backend changes do stop it; mounted only controls notifications to this UI.
  const current = () => feedback === state && sameScope(state.context, captureDisplayContext())
  const notify = () => {
    if (!current()) return
    if (!state.views.size) for (const [lane, choice] of state.choices)
      if (!choice.running && equal(choice.desired, choice.confirmed)) state.choices.delete(lane)
    state.revision++
    state.listeners.forEach(listener => listener())
  }
  useEffect(() => {
    const snapshot = view.current
    snapshot.mounted = true
    state.views.add(snapshot)
    return () => {
      snapshot.mounted = false
      state.views.delete(snapshot)
      if (state.choices.size) notify()
    }
  }, [state])

  useEffect(() => {
    if (cached || !current()) return
    let changed = false
    for (const [lane, choice] of state.choices) {
      if (choice.running) continue
      if (Object.entries(choice.desired).every(([slug, value]) => {
        const visible = [...state.views].filter(view => !view.cached).flatMap(view => view.rows.filter(row => row.slug === slug))
        return visible.length > 0 && visible.every(row => enabled(row) === value)
      })) {
        state.choices.delete(lane)
        changed = true
      }
    }
    if (changed) notify()
  })

  const on = (row: Pick<ExperienceRow, "slug" | "state">) => {
    let value = enabled(row)
    if (!cached) for (const choice of state.choices.values())
      if (Object.hasOwn(choice.desired, row.slug)) value = choice.desired[row.slug]
    return value
  }
  const run = (toggle: Toggle) => {
    if (!view.current.mounted || view.current.cached || !current()) return
    const lane = toggle.realtime ? "realtime" : `guardian:${toggle.slug}`
    let choice = state.choices.get(lane)
    if (!choice) {
      const known = toggle.realtime ? rows.filter(row => row.mode === "realtime") : rows.filter(row => row.slug === toggle.slug)
      const confirmed = Object.fromEntries(known.map(row => [row.slug, enabled(row)]))
      for (const slug of Object.keys(toggle.values)) if (!Object.hasOwn(confirmed, slug)) confirmed[slug] = false
      choice = {confirmed, desired: confirmed, version: 0, running: false, latest: toggle, exclusive: false}
    }
    const desired = {...choice.desired, ...toggle.values}
    const opening = toggle.realtime && Object.keys(toggle.values).find(slug => toggle.values[slug])
    if (opening) for (const slug of Object.keys(desired)) desired[slug] = slug === opening
    if (equal(choice.desired, desired)) return
    choice.desired = desired
    state.choices.set(lane, choice)
    choice.latest = {...toggle, after: result => {
      if (view.current.mounted && current()) toggle.after?.(result)
    }}
    choice.version++
    notify()
    if (choice.running) return
    const selected = choice
    const execute = async () => {
      selected.running = true
      try {
        while (current() && !equal(selected.desired, selected.confirmed)) {
          const request = selected.latest
          const version = selected.version
          const values = {...selected.desired}
          const previous = Object.keys(selected.confirmed).find(slug => selected.confirmed[slug])
          const opening = Object.keys(values).find(slug => values[slug])
          // The server owns realtime exclusivity. Turning the group off must
          // target the confirmed active row, which may differ from the last tap.
          const slug = request.realtime ? opening ?? previous : request.slug
          if (!slug) break
          const value = request.realtime ? opening !== undefined : values[slug]
          let ok = false
          try {ok = await request.action(current, slug, value)} catch {}
          if (!current()) return
          if (ok) {
            selected.confirmed = {...selected.confirmed, ...values}
            if (request.realtime && value) {
              selected.exclusive = true
              for (const known of Object.keys(selected.confirmed)) selected.confirmed[known] = known === slug
            }
            if (version === selected.version) request.after?.({slug, value, previous})
          } else if (version === selected.version) selected.desired = {...selected.confirmed}
          // runAction performs the single success invalidation. Do not reload
          // here: newer taps only need the final outstanding desired value.
          notify()
        }
      } finally {
        selected.running = false
        notify()
      }
    }
    void execute()
  }
  return {on, run}
}
