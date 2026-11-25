import {currentSession} from "../data/account"
import {hubSource} from "../data/source"
/** Account and actual perception backend, independent of conversation connector. */
export function realityTimingAccount(): string {
  const user = currentSession()?.userId, source = hubSource().config
  return user && source.kind === "http" ? JSON.stringify([user, source.baseUrl]) : ""
}
