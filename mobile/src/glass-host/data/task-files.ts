/**
 * Open one file of a task: download it (the user's own signed request) into the cache, then hand it to the
 * system share sheet, where Word, WPS, a PDF reader or a gallery can open it.
 */
import {File, Paths} from "expo-file-system"
import Share from "react-native-share"
import type {TaskFileRequest, TaskItem} from "./tasks"

export async function openTaskFile(item: TaskItem, request: TaskFileRequest): Promise<boolean> {
  const name = (item.file_name || item.title || "file").replace(/[\\/]/g, "_")
  const target = new File(Paths.cache, `task-${item.item_id}-${name}`)
  try {
    if (!target.exists) await File.downloadFileAsync(request.url, target, {headers: request.headers, idempotent: true})
    await Share.open({url: target.uri, type: item.media_type, filename: name, failOnCancel: false})
    return true
  } catch {
    return false
  }
}
