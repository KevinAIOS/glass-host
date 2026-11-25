/** Chinese copy helpers for times and sizes, following the design's wording. */
const MIN = 60_000
const HOUR = 60 * MIN
const pad = (n: number) => String(n).padStart(2, "0")

export const clock = (at: number) => {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const startOfDay = (at: number) => {
  const d = new Date(at)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
const startOfYesterday = (now: number) => {
  const d = new Date(now)
  d.setDate(d.getDate() - 1)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
const calendarDate = (at: number, now: number) => {
  const d = new Date(at)
  const year = d.getFullYear() !== new Date(now).getFullYear() ? `${d.getFullYear()} 年 ` : ""
  return `${year}${d.getMonth() + 1} 月 ${d.getDate()} 日`
}
/** 刚刚 / 12 分钟前 / 1 小时前 / 昨天 / 9 月 17 日 */
export function ago(at: number, now = Date.now()) {
  const diff = Math.max(0, now - at)
  if (diff < MIN) return "刚刚"
  if (diff < HOUR) return `${Math.floor(diff / MIN)} 分钟前`
  if (at >= startOfDay(now)) return `${Math.floor(diff / HOUR)} 小时前`
  if (at >= startOfYesterday(now)) return "昨天"
  return calendarDate(at, now)
}
/** Day group labels for Assets: 今天 / 昨天 / 9 月 17 日 */
export function dayLabel(at: number, now = Date.now()) {
  if (at >= startOfDay(now)) return "今天"
  if (at >= startOfYesterday(now)) return "昨天"
  return calendarDate(at, now)
}

const fullDate = (at: number) => {
  const d = new Date(at)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}
/** Insert local date headings without changing the records, order or cite indexes. */
export function timelineRows<T extends {at: number}>(items: readonly T[]): {item: T; index: number; day?: string}[] {
  let previous: string | undefined
  return items.map((item, index) => {
    const date = fullDate(item.at)
    const day = date === previous ? undefined : date
    previous = date
    return {item, index, ...(day ? {day} : {})}
  })
}
/** A time-only range would incorrectly merge recordings from different days. */
export function timelineSpan(items: readonly {at: number}[]) {
  if (!items.length) return ""
  const first = items[0].at, last = items[items.length - 1].at
  return items.every(item => fullDate(item.at) === fullDate(first))
    ? `${clock(first)}–${clock(last)}`
    : `${fullDate(first)} ${clock(first)}–${fullDate(last)} ${clock(last)}`
}
/** 48 分钟 / 2 小时 5 分钟 */
export function elapsed(from: number, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - from) / MIN))
  if (minutes < 60) return `${minutes} 分钟`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`
}
/** 还能用 5 小时 */
export const remaining = (minutes: number) =>
  minutes >= 60 ? `还能用 ${Math.round(minutes / 60)} 小时` : `还能用 ${minutes} 分钟`
export const formatName = {
  report: "Report",
  timeline: "Timeline",
  list: "List",
  metric: "Metric",
  gallery: "Gallery",
  document: "Document",
} as const
/** Capability names used in copy. */
export const capabilityName: Record<string, string> = {
  camera: "摄像头",
  microphone: "麦克风",
  speaker: "扬声器",
  display: "显示",
  imu: "动作传感器",
}

/** Market uses the Experience's resolved labels, including the backend's default marker. */
export function marketRuntimeRows(value: unknown): [string, string][] {
  if (!value || typeof value !== "object") return []
  const runtime = value as Record<string, unknown>
  const rows: [string, string][] = []
  for (const [field, label] of [["model", "模型"], ["voice", "声音"]] as const) {
    const text = runtime[field]
    if (typeof text === "string" && text.trim()) rows.push([label, text.trim()])
  }
  return rows
}
