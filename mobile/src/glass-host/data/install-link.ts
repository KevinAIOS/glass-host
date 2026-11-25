/**
 * 安装测试版: Console hands a developer an install link, `aios://install/<token>`
 * (hub-core console/ship.py, link_view). The phone redeems it with
 * POST /api/v1/phone/install-links/<token>/redeem, which installs the release
 * onto the signed-in account and this device. Links live 10 minutes and work once.
 *
 * Everything here is pure: parsing what the user pasted or scanned, the deep
 * link, and the Chinese copy for each error code the backend sends.
 */
import {ApiError} from "./api"

/** `secrets.token_urlsafe(18)` is 24 characters; accept a little either way. */
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/
const LINK = /aios:\/\/install\/([A-Za-z0-9_-]+)/
/** What Console prints next to the QR (「安装码 ABCD-EFGH」): only a hint, not redeemable. */
const HINT = /^[A-Za-z0-9_-]{4}[-\s][A-Za-z0-9_-]{4}$/

export type InstallInput =
  | {kind: "token"; token: string}
  /** The short 安装码 shown in Console: the full link is needed. */
  | {kind: "hint"}
  | {kind: "empty"}
  | {kind: "invalid"}

/** What the user pasted, typed or scanned: the full link, the bare code, or text that contains the link. */
export function parseInstallInput(raw: string | null | undefined): InstallInput {
  const text = (raw ?? "").trim()
  if (!text) return {kind: "empty"}
  const link = text.match(LINK)
  if (link) return TOKEN.test(link[1]) ? {kind: "token", token: link[1]} : {kind: "invalid"}
  if (/^aios:\/\//i.test(text)) return {kind: "invalid"}
  if (HINT.test(text)) return {kind: "hint"}
  const bare = text.replace(/^安装码[:：\s]*/, "")
  return TOKEN.test(bare) ? {kind: "token", token: bare} : {kind: "invalid"}
}

/** The input's problem in plain words, or undefined when it is a usable code. */
export function inputProblem(input: InstallInput): string | undefined {
  switch (input.kind) {
    case "token":
      return undefined
    case "empty":
      return "先粘贴安装链接，或者扫 Console 上的二维码"
    case "hint":
      return "这是安装码的简写，装不了。请在 Console 里复制完整链接，或者直接扫码"
    case "invalid":
      return "这不是 AIOS 的安装链接。链接长这样：aios://install/…"
  }
}

/**
 * A deep link that opens the app: only `aios://install/<token>`, exactly.
 * Anything else (sideload links, query strings, extra path) is not ours.
 */
export function installDeepLinkToken(url: string | null | undefined): string | null {
  const m = url?.match(/^aios:\/\/install\/([A-Za-z0-9_-]+)\/?$/)
  return m && TOKEN.test(m[1]) ? m[1] : null
}

/** The same 「ABCD-EFGH」 Console shows, so the two screens can be matched by eye. */
export const tokenHint = (token: string) => `${token.slice(0, 4).toUpperCase()}-${token.slice(4, 8).toUpperCase()}`

export type InstallChannel = "self" | "cohort" | "store"
export const CHANNEL_LABEL: Record<InstallChannel, string> = {self: "只给自己", cohort: "测试批次", store: "商店"}
export const channelLabel = (channel: string) => CHANNEL_LABEL[channel as InstallChannel] ?? channel

/** POST …/redeem → 200. */
export type RedeemResult = {
  ok: true
  installed: {
    slug: string
    name: string
    version: string
    channel: string
    product_id: string
    device_id?: string | null
  }
}

/** A refused redeem, carrying the backend's code (`{"detail": {"code", "message"}}`). */
export class InstallLinkError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(installErrorMessage(code, status))
  }
}

/** Reads FastAPI's `{"detail": {"code": …}}`; undefined when the body is something else. */
export function errorCodeOf(body: unknown): string | undefined {
  const detail = (body as {detail?: unknown} | null)?.detail
  const code = (detail as {code?: unknown} | null)?.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined
}

export const EXPIRED_OR_USED = "链接已过期或已被使用，回 Console 再生成一个"
const MESSAGES: Record<string, string> = {
  INSTALL_LINK_EXPIRED: EXPIRED_OR_USED,
  INSTALL_LINK_USED: EXPIRED_OR_USED,
  INSTALL_LINK_NOT_FOUND: "找不到这个安装链接。看看有没有复制全，或者回 Console 再生成一个",
  INSTALL_LINK_OUTDATED: "这个通道已经换了新版本，回 Console 再生成一个",
  CHANNEL_SELF_ONLY: "这一版「只给自己」，只有发布它的账号能装。换那个账号登录，或者让开发者发到测试批次",
  NOT_IN_COHORT: "你的账号不在这个测试批次里，请开发者把你加进来",
  COHORT_GONE: "这个测试批次已经删掉了，回 Console 再生成一个",
  CHANNEL_EMPTY: "这个通道还没有发过版本，开发者要先发布",
  DISTRIBUTION_STOPPED: "这一版已经停止分发，装不了了",
  RELEASE_SNAPSHOT_MISSING: "这一版的安装包有问题，开发者需要重新发布",
  RELEASE_DIGEST_MISMATCH: "这一版的安装包有问题，开发者需要重新发布",
  INSTALL_FAILED: "这一版的安装包有问题，开发者需要重新发布",
  NOT_APPROVED: "这一版还没审核通过，暂时装不了",
  ONLY_EXPERIENCE: "这个作品不是 Experience，现在只能这样装 Experience",
  WORK_NOT_FOUND: "这个作品已经删掉了",
  RELEASE_NOT_FOUND: "这一版已经没有了，回 Console 再生成一个",
  PHONE_ACCOUNT_REQUIRED: "要先登录手机账号才能安装",
  INSTALL_RECORD_FAILED: "装到一半没记下来，再试一次",
}

/** Chinese copy for a refused redeem. Never the raw server text or a stack. */
export function installErrorMessage(code: string, status?: number): string {
  if (MESSAGES[code]) return MESSAGES[code]
  if (code === "offline") return "连不上后端，检查网络后再试"
  if (status === 401) return MESSAGES.PHONE_ACCOUNT_REQUIRED
  if (status === 404) return MESSAGES.INSTALL_LINK_NOT_FOUND
  return status ? `没装上（${status}），稍后再试` : "没装上，稍后再试"
}

/** Worth trying the same link again (the link was not used up). */
export const retryable = (code: string) => code === "offline" || code === "INSTALL_RECORD_FAILED" || !MESSAGES[code]

/** Any redeem failure → what the screen says, and whether 再试一次 makes sense. */
export function describeRedeemError(error: unknown): {message: string; retry: boolean} {
  if (error instanceof InstallLinkError) return {message: error.message, retry: retryable(error.code)}
  if (error instanceof ApiError) {
    if (error.code === "offline") return {message: installErrorMessage("offline"), retry: true}
    return {message: installErrorMessage(`HTTP_${error.status ?? 0}`, error.status), retry: error.status !== 401}
  }
  return {message: "没装上，稍后再试", retry: true}
}

/** The steps of the 安装测试版 page. */
export type InstallPhase =
  | {kind: "input"; problem?: string}
  | {kind: "scan"}
  | {kind: "confirm"; token: string}
  | {kind: "redeeming"; token: string}
  | {kind: "done"; installed: RedeemResult["installed"]}
  | {kind: "failed"; token: string; message: string; retry: boolean}

/** Where the page starts: a code from a deep link goes straight to 确认. */
export const initialPhase = (token?: string): InstallPhase =>
  token && parseInstallInput(token).kind === "token" ? {kind: "confirm", token} : {kind: "input"}
