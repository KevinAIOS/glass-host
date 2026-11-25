import type {InboxItem} from "../../data/types"

/** Poll only in the foreground, with one request in flight; waking the app refreshes immediately. */
export function watchForegroundInbox(deps: {
  active(): boolean
  onChange(listener: (active: boolean) => void): () => void
  reload(): Promise<void>
  every(fn: () => void, ms: number): () => void
}): () => void {
  let active = deps.active(), loading = false, stopped = false
  const refresh = () => {
    if (stopped || !active || loading) return
    loading = true
    void deps.reload().catch(() => {}).finally(() => {loading = false})
  }
  const off = deps.onChange(value => {active = value; if (active) refresh()})
  const stopTimer = deps.every(refresh, 3000)
  refresh()
  return () => {stopped = true; off(); stopTimer()}
}

/** One immediate question at a time; dismissed items remain available in 需要你. */
export class AutomaticInboxPrompts {
  private shown = new Set<string>()
  private active: string | undefined

  take(items: readonly InboxItem[] | undefined, running: ReadonlySet<string>, now = Date.now()): InboxItem | undefined {
    if (this.active) return undefined
    const pending = (item: InboxItem) => item.state === "pending" &&
      (item.expires_at === undefined || item.expires_at > now) && !this.shown.has(item.item_id)
    const item = items?.find((item) => pending(item) && item.urgent === true) ??
      items?.find((item) => pending(item) && item.kind === "permission" && running.has(item.experience))
    if (item) {
      this.active = item.item_id
      this.shown.add(item.item_id)
    }
    return item
  }

  finished(itemId: string) {
    if (this.active === itemId) this.active = undefined
  }
}
