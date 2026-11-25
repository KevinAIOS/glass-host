/**
 * Task assets: what 可乐's background hands over, grouped by task (Hub artifacts/tasks.py).
 * A task is a history of deliveries; a delivery is a sentence plus documents and files of any type.
 */
export type TaskItem = {
  item_id: string
  kind: "document" | "file"
  title: string
  media_type: string
  text?: string
  file_name?: string
  size?: number
}
export type TaskDelivery = {
  delivery_id: string
  task_id?: string
  task_title?: string
  source?: string
  explanation: string
  created_at: number
  items: TaskItem[]
}
export type TaskSummary = {
  task_id: string
  title: string
  source: string
  created_at: number
  updated_at: number
  deliveries: number
  items: number
  last_explanation: string
}
export type TaskDetail = {
  task_id: string
  title: string
  source: string
  created_at: number
  updated_at: number
  deliveries: TaskDelivery[]
}
/** What the phone needs to download one file of a task (the signed-in user's own request). */
export type TaskFileRequest = {url: string; headers: Record<string, string>}

/** 「2 个文档 · 1 个文件」 */
export function taskItemsLine(items: TaskItem[]): string {
  const docs = items.filter((i) => i.kind === "document").length
  const files = items.length - docs
  const parts = [docs ? `${docs} 个文档` : "", files ? `${files} 个文件` : ""].filter(Boolean)
  return parts.join(" · ") || "一段说明"
}
/** 1.2 MB / 340 KB */
export function fileSize(bytes?: number): string {
  if (!bytes) return ""
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
