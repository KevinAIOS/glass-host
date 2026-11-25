/**
 * The real wiring for 「AIOS 拍的照片」: the legacy `mediaStore` (durable
 * on-phone assets, the store the old MediaPanel shows) behind the Hub's
 * MediaGateway, plus the system share sheet for its files.
 */
import Share from "react-native-share"
import {mediaStore} from "../media-native"
import {MediaGateway, shareMimeType, type MediaItem} from "./media"

export const hubMedia = new MediaGateway(mediaStore)

/** Opens the system share sheet with the files. Resolves false when nothing was shared (dismissed or failed). */
export async function shareMedia(items: MediaItem[]): Promise<boolean> {
  if (!items.length) return false
  try {
    if (items.length === 1) await Share.open({url: items[0].uri, type: items[0].mimeType, failOnCancel: false})
    else await Share.open({urls: items.map((i) => i.uri), type: shareMimeType(items), failOnCancel: false})
    return true
  } catch {
    return false
  }
}
