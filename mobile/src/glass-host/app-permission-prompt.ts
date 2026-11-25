/**
 * App 内权限. A miniapp that asks for the microphone, camera, location… at
 * runtime used to be refused quietly. Now the question reaches the person as
 * the Hub's centered dialog (the same one Experience permissions use):
 *
 *   「字幕」想用你的麦克风 —— 不行 / 可以
 *
 * 权限只问一次: after 可以 the grant is kept in the Host's permission store
 * until the App is uninstalled. 不行 is remembered for this run, so the App
 * cannot nag; it is asked again the next time it is opened.
 *
 * Two entry points share this:
 *  - before launch (openLocalApp): every declared permission not yet decided
 *    is asked, so the App's first request already passes;
 *  - at runtime (the engine consulting the grant policy): a still-undecided
 *    declared permission is asked once; on 可以 the grant is written and the
 *    App restarted so the native context gets its new permission set.
 *    Only for an App the person opened in this session: Apps restored in the
 *    background at start-up keep the quiet refusal (2026-09-26 every restored
 *    App asked for everything at launch, one dialog stacked on the next).
 *
 * Dialogs are shown one at a time, never stacked.
 *
 * This module is pure: the dialog and the store are handed in.
 */
import type {AppPermission, PermissionManifest} from "../../modules/engine/src/services/MiniappPermissionPolicy"
import {APP_PERMISSIONS, declaredPermissions} from "../../modules/engine/src/services/MiniappPermissionPolicy"

export const PERMISSION_LABELS: Record<AppPermission, string> = {
  MICROPHONE: "麦克风",
  CAMERA: "摄像头",
  LOCATION: "位置",
  BACKGROUND_LOCATION: "后台位置",
  READ_NOTIFICATIONS: "读取通知",
  POST_NOTIFICATIONS: "发送通知",
  CALENDAR: "日历",
}
const PURPOSES: Record<AppPermission, string> = {
  MICROPHONE: "听你和身边人说的话",
  CAMERA: "看眼镜看到的画面",
  LOCATION: "知道你在哪",
  BACKGROUND_LOCATION: "你没打开它的时候也知道你在哪",
  READ_NOTIFICATIONS: "读手机上的通知",
  POST_NOTIFICATIONS: "给你发通知",
  CALENDAR: "看你的日程",
}

export type PermissionAsk = {
  packageName: string
  appName: string
  permission: AppPermission
  title: string
  message: string
}
/** Shows the centered dialog; resolves true for 可以. Registered by the Hub shell. */
export type Prompter = (ask: PermissionAsk) => Promise<boolean>
export type GrantStore = {
  granted(packageName: string, manifest?: PermissionManifest): string[]
  set(packageName: string, manifest: PermissionManifest, permission: AppPermission, allowed: boolean): void
}

/** The App's display name, when its manifest carries one. */
export function appDisplayName(packageName: string, manifest?: PermissionManifest): string {
  const name = (manifest as {name?: unknown} | undefined)?.name
  return typeof name === "string" && name.trim() ? name.trim() : packageName
}
export function askCopy(packageName: string, permission: AppPermission, manifest?: PermissionManifest): PermissionAsk {
  const appName = appDisplayName(packageName, manifest)
  return {
    packageName,
    appName,
    permission,
    title: `「${appName}」想用你的${PERMISSION_LABELS[permission]}`,
    message: `${PURPOSES[permission]}。同意后就不再问，直到你卸载它。`,
  }
}
/** Declared permissions that are neither granted nor refused in this run. */
export function undecided(store: GrantStore, refused: Set<string>, packageName: string, manifest?: PermissionManifest): AppPermission[] {
  const granted = new Set(store.granted(packageName, manifest))
  return APP_PERMISSIONS.filter(
    (p) => declaredPermissions(manifest).includes(p) && !granted.has(p) && !refused.has(`${packageName}:${p}`),
  )
}

export type AskerHooks = {
  /** After 可以 at runtime: the App must be restarted for the native context to learn the grant. */
  restart?(packageName: string): Promise<void>
  /** Android's own consent for the microphone etc.; throws when refused. */
  system?(permission: AppPermission): Promise<void>
}

export class AppPermissionAsker {
  private prompter: Prompter | undefined
  private queue: (() => void)[] = []
  /** One dialog at a time: the next ask waits for the current one to close. */
  private chain: Promise<unknown> = Promise.resolve()
  private readonly refused = new Set<string>()
  /** Apps the person opened in this session; only these are asked at runtime. */
  private readonly foreground = new Set<string>()
  private readonly inFlight = new Map<string, Promise<boolean>>()
  constructor(
    private readonly store: GrantStore,
    private hooks: AskerHooks = {},
  ) {}
  /** The Host wires the App lifecycle in after both modules exist. */
  configure(hooks: AskerHooks) {
    this.hooks = {...this.hooks, ...hooks}
  }

  /** The Hub shell registers the centered dialog here; asks made before that wait for it. */
  setPrompter(prompter: Prompter | undefined) {
    this.prompter = prompter
    if (prompter) for (const run of this.queue.splice(0)) run()
  }
  private prompt(ask: PermissionAsk): Promise<boolean> {
    const show = (): Promise<boolean> => {
      if (this.prompter) return this.prompter(ask)
      return new Promise((resolve) => this.queue.push(() => resolve(this.prompter!(ask))))
    }
    const turn = this.chain.then(show, show)
    this.chain = turn.catch(() => undefined)
    return turn
  }
  /** The person opened this App: runtime asks may reach them while it is open. */
  opened(packageName: string) {
    this.foreground.add(packageName)
    this.reopened(packageName)
  }
  /** The App's page was left: runtime asks go back to the quiet refusal. */
  closed(packageName: string) {
    this.foreground.delete(packageName)
  }
  /** The App was opened again: its earlier 不行 no longer stands. */
  reopened(packageName: string) {
    for (const key of [...this.refused]) if (key.startsWith(`${packageName}:`)) this.refused.delete(key)
  }
  forget(packageName: string) {
    this.reopened(packageName)
    this.foreground.delete(packageName)
  }

  /** Asks one permission (deduplicated while the dialog is up). Resolves true when granted. */
  ask(packageName: string, permission: AppPermission, manifest: PermissionManifest, {restart = false} = {}): Promise<boolean> {
    const key = `${packageName}:${permission}`
    const pending = this.inFlight.get(key)
    if (pending) return pending
    const run = (async () => {
      if (this.store.granted(packageName, manifest).includes(permission)) return true
      if (this.refused.has(key)) return false
      const yes = await this.prompt(askCopy(packageName, permission, manifest))
      if (!yes) {
        this.refused.add(key)
        return false
      }
      try {
        await this.hooks.system?.(permission)
      } catch {
        this.refused.add(key)
        return false
      }
      this.store.set(packageName, manifest, permission, true)
      if (restart) await this.hooks.restart?.(packageName)
      return true
    })().finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, run)
    return run
  }
  /** Before launch: every declared permission not decided yet, one dialog after another. */
  async askBeforeLaunch(packageName: string, manifest: PermissionManifest): Promise<AppPermission[]> {
    const granted: AppPermission[] = []
    for (const permission of undecided(this.store, this.refused, packageName, manifest))
      if (await this.ask(packageName, permission, manifest)) granted.push(permission)
    return granted
  }
  /** At runtime, from the synchronous grant check: schedule the dialog for what is still undecided. */
  noticeUndecided(packageName: string, manifest?: PermissionManifest) {
    if (!manifest?.version || !this.foreground.has(packageName)) return
    for (const permission of undecided(this.store, this.refused, packageName, manifest))
      if (!this.inFlight.has(`${packageName}:${permission}`))
        void this.ask(packageName, permission, manifest, {restart: true}).catch(() => undefined)
  }
}
