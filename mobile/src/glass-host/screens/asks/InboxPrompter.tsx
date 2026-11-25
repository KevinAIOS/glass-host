import {useEffect, useRef, useState} from "react"
import {AppState} from "react-native"
import {useHubSource} from "../../data/source"
import {invalidate, useQuery} from "../../data/store"
import {useHub} from "../context"
import {openAsk} from "./AskSheets"
import {AutomaticInboxPrompts, watchForegroundInbox} from "./automatic-inbox"

/** One Hub-wide prompter: every tab receives urgent questions while the phone app is foreground. */
export function InboxPrompter() {
  const h = useHub()
  const source = useHubSource()
  const inbox = useQuery("inbox", s => s.api.inbox())
  const home = useQuery("home", s => s.api.home())
  const scope = useRef<{prompts: AutomaticInboxPrompts; abort: AbortController} | null>(null)
  const [completed, setCompleted] = useState(0)
  useEffect(() => {
    const value = {prompts: new AutomaticInboxPrompts(), abort: new AbortController()}
    scope.current = value
    return () => value.abort.abort()
  }, [source])
  useEffect(() => watchForegroundInbox({
    active: () => AppState.currentState === "active",
    onChange: listener => {const sub = AppState.addEventListener("change", state => listener(state === "active")); return () => sub.remove()},
    reload: inbox.reload,
    every: (fn, ms) => {const timer = setInterval(fn, ms); return () => clearInterval(timer)},
  }), [inbox.reload, source])
  useEffect(() => {
    const current = scope.current
    if (!current || current.abort.signal.aborted || AppState.currentState !== "active") return
    const item = current.prompts.take(inbox.data, new Set(home.data?.happening.map(r => r.slug)))
    if (!item) return
    void openAsk(h, item.item_id, {signal: current.abort.signal}).finally(() => {
      current.prompts.finished(item.item_id)
      if (current.abort.signal.aborted) return
      invalidate()
      setCompleted(value => value + 1)
    })
  }, [inbox.data, home.data?.happening, h, source, completed])
  return null
}
