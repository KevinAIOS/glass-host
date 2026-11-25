/**
 * 称呼 · how the glasses and Experiences address the person.
 *
 * Optional, set only by the person on the 账号 page, never asked for anywhere
 * else. Kept by the backend (CloudBase aios_user_settings, key `call_name`).
 * Pure: shared by the 账号 page, the home avatar and the tests.
 */
import type {Me} from "./types"

export const CALL_NAME_MAX = 20

/** What the 账号 page and the avatar show. `callName` is null until the person sets one. */
export type AccountView = {callName: string | null; phone?: string}

/** As the backend will keep it: one line, trimmed, inner runs of space collapsed. */
export function cleanCallName(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ")
}
/** 保存 is available only for a name the backend accepts. */
export function callNameAcceptable(text: string): boolean {
  const name = cleanCallName(text)
  return name.length > 0 && [...name].length <= CALL_NAME_MAX
}
/** The avatar's letter: the first character of the 称呼 (upper-cased when it has a case). */
export function callNameInitial(name: string | null | undefined): string | null {
  const first = name ? [...cleanCallName(name)][0] : undefined
  return first ? first.toLocaleUpperCase() : null
}
/** +8613812345678 / 13812345678 → 138 **** 5678 */
export function maskAccountPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "")
  const local = digits.length > 11 && digits.startsWith("86") ? digits.slice(2) : digits
  return local.length >= 7 ? `${local.slice(0, 3)} **** ${local.slice(-4)}` : local
}
export function accountView(me: Me): AccountView | null {
  if (!me.signed_in) return null
  return {callName: me.user.call_name?.trim() || null, phone: me.user.phone}
}
