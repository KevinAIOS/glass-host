import type {TaskDelivery, TaskDetail, TaskFileRequest, TaskSummary} from "./tasks"
import type {
  OutputFallbackChoice,
  ActionResult,
  Answer,
  AssetsPage,
  Consent,
  ConsentChange,
  DeveloperPage,
  ExperienceDetail,
  Feedback,
  HeldOutput,
  Home,
  InboxItem,
  MarketPage,
  CallNameResult,
  Me,
  MyExperiences,
  OutputFormat,
  PermissionChange,
  PermissionRow,
  PermissionUsage,
  PrivacySummary,
  Reader,
  UserSettings,
  AssistantSettings,
} from "./types"
import type {RedeemResult} from "./install-link"

/**
 * The AIOS Hub data interface: one method per route in the phone contract
 * (contracts/phone/v1alpha/routes.json, 21 routes served under /api/v1/phone).
 *
 * Methods that may need the user's confirmation return an ActionResult; when it
 * carries `needs_confirm` the screen shows the centered alert and calls again
 * with `confirmed = true`. Only the backend decides when a confirmation is needed.
 */
export interface PhoneApi {
  /** GET /home */
  home(): Promise<Home>
  /** GET /experiences */
  experiences(): Promise<MyExperiences>
  /** GET /experiences/{slug} */
  experience(slug: string): Promise<ExperienceDetail>
  /**
   * POST /experiences/{slug}/enabled. `confirmed` is not in the contract yet
   * (lanes/E-契约问题.md #1): swapping the realtime one while it is working needs
   * the same confirm-then-retry as stop. Sent as ?confirmed=true, ignored by a
   * backend that does not know it.
   */
  setEnabled(slug: string, enabled: boolean, confirmed?: boolean): Promise<ActionResult>
  /** POST /experiences/{slug}/output-fallback: 没有屏幕时，它要给你看的内容怎么办 */
  setOutputFallback(slug: string, choice: OutputFallbackChoice): Promise<ActionResult>
  /** POST /experiences/{slug}/stop?confirmed= */
  stop(slug: string, confirmed?: boolean): Promise<ActionResult>
  /** POST /experiences/{slug}/permissions/{permission}?confirmed= */
  setPermission(
    slug: string,
    permission: string,
    state: PermissionChange["state"],
    confirmed?: boolean,
  ): Promise<ActionResult>
  /** GET /experiences/{slug}/permissions */
  permissions(slug: string): Promise<PermissionRow[]>
  /** GET /experiences/{slug}/permission-usage?limit= */
  permissionUsage(slug: string, limit?: number): Promise<PermissionUsage[]>
  /** GET /experiences/{slug}/consents */
  consents(slug: string): Promise<Consent[]>
  /** POST /experiences/{slug}/consents */
  setConsent(slug: string, change: ConsentChange): Promise<ActionResult>
  /** GET /inbox?state= (default pending) */
  inbox(state?: InboxItem["state"]): Promise<InboxItem[]>
  /** POST /inbox/{item_id}/answer */
  answer(itemId: string, answer: Answer): Promise<ActionResult>
  /** GET /market?category=&q=&cursor= */
  market(query?: {category?: string; q?: string; cursor?: string}): Promise<MarketPage>
  /** GET /developers/{developer_id} */
  developer(developerId: string): Promise<DeveloperPage>
  /** GET /assets?format=&experience=&q=&cursor= */
  assets(query?: {format?: OutputFormat; experience?: string; q?: string; cursor?: string}): Promise<AssetsPage>
  /** GET /assets/{output_id} */
  asset(outputId: string): Promise<Reader>
  /** Task assets (可乐's background): GET /tasks, /tasks/deliveries, /tasks/{id}; DELETE /tasks/{id}. Optional:
   * an API without them simply has no tasks. */
  tasks?(): Promise<{tasks: TaskSummary[]}>
  taskDeliveries?(): Promise<{deliveries: TaskDelivery[]}>
  task?(taskId: string): Promise<TaskDetail>
  deleteTask?(taskId: string, confirmed?: boolean): Promise<ActionResult>
  taskFileRequest?(itemId: string): Promise<TaskFileRequest>
  /** DELETE /assets/{output_id}?confirmed= */
  deleteAsset(outputId: string, confirmed?: boolean): Promise<ActionResult>
  /** GET /settings/interrupt */
  interruptSettings(): Promise<UserSettings>
  /** PUT /settings/interrupt */
  saveInterruptSettings(settings: UserSettings): Promise<ActionResult>
  /** GET /interrupt/held?limit= — 刚才没打扰你的 */
  held(limit?: number): Promise<HeldOutput[]>
  /** POST /interrupt/feedback — 划掉 / 静音 1 小时 / 今天 / 永远 */
  feedback(feedback: Feedback): Promise<ActionResult>
}

/**
 * Not in the phone contract yet (see lanes/E-契约问题.md). The fake source
 * implements them so the design's flows work; the HTTP source maps them onto
 * the existing /api/v1/platform endpoints where one exists.
 */
export interface PhoneApiExtras {
  /** Market → 安装. Existing platform endpoint: POST /api/v1/platform/products/{id}/install. */
  install(productId: string): Promise<ActionResult>
  /** Experience page → 卸载: POST /api/v1/phone/experiences/{slug}/uninstall?confirmed= (stops it first, then removes the installation). */
  uninstall(slug: string, confirmed?: boolean): Promise<ActionResult>
  /** Market categories (existing: GET /api/v1/platform/catalog/categories). */
  categories(): Promise<string[]>
  /**
   * 安装测试版: POST /api/v1/phone/install-links/{token}/redeem (hub-core console/ship.py).
   * Throws InstallLinkError with the backend's code when it refuses.
   */
  redeemInstallLink(token: string): Promise<RedeemResult>
  /** 账号: who is signed in (GET /api/v1/phone/auth/me). */
  me(): Promise<Me>
  /** 账号 → 怎么称呼你 (POST /api/v1/phone/auth/me/name); kept in CloudBase by the backend. */
  setCallName(name: string): Promise<CallNameResult>
  /** 隐私 · 按 Experience 看 (GET /api/v1/phone/privacy/summary). */
  privacySummary(): Promise<PrivacySummary>
  /** 助手音色: the provider packages (GET /api/v1/phone/settings/assistant). */
  assistantSettings(): Promise<AssistantSettings>
  /** 助手音色 → 选一家 (PUT /api/v1/phone/settings/assistant); takes effect at the next activation. */
  saveAssistantSettings(packageId: string | null): Promise<AssistantSettings>
}

export type HubApi = PhoneApi & PhoneApiExtras

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: "offline" | "not_found" | "server" | "invalid",
    readonly status?: number,
  ) {
    super(message)
  }
}
