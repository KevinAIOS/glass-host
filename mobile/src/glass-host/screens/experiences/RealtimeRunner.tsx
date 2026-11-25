import {useEffect, useRef, useState, useSyncExternalStore} from "react"
import {useDevices} from "../../data/device"
import {useHubSource} from "../../data/source"
import {invalidate, useQuery} from "../../data/store"

const RETRY_MS = 60_000

/** Why the last start of each Experience failed, for its 正在发生 card (cleared when it starts). */
const startErrors = new Map<string, string>()
const listeners = new Set<() => void>()
const setStartError = (slug: string, message: string | null) => {
  if (message === null) startErrors.delete(slug)
  else startErrors.set(slug, message)
  listeners.forEach((listener) => listener())
}
export function useStartError(slug: string): string | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => startErrors.get(slug),
  )
}

/**
 * 实时 Experience「开着」就在工作（HFAll：点圆圈换开哪一个），首页「正在发生」才有它。
 * Its Activity needs the glasses' sound and picture, which only this phone can give,
 * so the phone starts the one that is on whenever the glasses are connected; the
 * backend only records which one is on. 停下 turns it off, so nothing restarts it.
 */
export function RealtimeRunner() {
  const source = useHubSource()
  const mine = useQuery("experiences", (s) => s.api.experiences())
  const {active} = useDevices()
  const connected = active?.phase === "connected"
  const wanted = mine.data?.realtime.find((row) => row.state === "enabled" && row.needs !== "permission" && row.needs !== "capability")
  const tried = useRef<{slug: string; at: number} | null>(null)
  // Re-check on a clock too, so a failed start really is tried again after RETRY_MS.
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 15_000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!wanted || !connected || source.fake) return
    const at = Date.now()
    if (tried.current?.slug === wanted.slug && at - tried.current.at < RETRY_MS) return
    tried.current = {slug: wanted.slug, at}
    const slug = wanted.slug
    void startRealtime(slug)
      .then(() => {
        setStartError(slug, null)
        invalidate()
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.warn("AIOS_REALTIME_START", message)
        setStartError(slug, message)
      })
  }, [wanted, connected, source, tick])
  return null
}

async function startRealtime(slug: string) {
  // Loaded here, not at import: the workbench owns native storage and the glasses bridge.
  const {runtimeWorkbench} = require("../../runtime-host") as typeof import("../../runtime-host")
  await runtimeWorkbench.refreshExperiences({force: true})
  await runtimeWorkbench.startExperience(`experience:${slug}`)
}
