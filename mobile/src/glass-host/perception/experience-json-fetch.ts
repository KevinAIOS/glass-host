import {Platform} from "react-native"
import {backgroundFetch} from "../background-fetch"
import {lanFetch} from "../data/lan-fetch"

/** Same private IPv4 rule as lanFetch: these endpoints need native LAN selection. */
export function isPrivateExperienceUrl(url: string): boolean {
  try {
    const octets = new URL(url).hostname.split(".").map(Number)
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) &&
      (octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168))
  } catch {return false}
}

/** Only the phone Experience JSON channel changes; LAN and iOS retain their transport. */
export function experienceJsonFetch(url: string, init: Parameters<typeof backgroundFetch>[1]): Promise<Response> {
  return Platform.OS === "android" && !isPrivateExperienceUrl(url)
    ? backgroundFetch(url, init)
    : lanFetch(url, init)
}
