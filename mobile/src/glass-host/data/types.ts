/**
 * Types for the AIOS Hub screens. The contract types are generated (read-only)
 * in contracts/aios; where the generator could only emit `{[k: string]: unknown}`
 * (oneOf / if-then shapes such as an inbox item or an output body) the narrowed
 * shape is written out here from the same JSON Schema.
 */
import type {
  ActionResult,
  Answer,
  AssetsPage,
  DeveloperPage,
  Device,
  Developer,
  EnableRequest,
  Entry,
  ExperienceDetail,
  ExperienceRow,
  Home,
  InboxPreview,
  MarketCard,
  MarketDetail,
  MarketPage,
  MetricBlock,
  MyExperiences,
  OutputBlock,
  OutputSummary,
  PermissionChange,
  PermissionRow,
  PrivacyPage,
  ReaderView,
  Running,
  Story,
  UserSettings,
  Rule,
  Leaf,
  Allow,
  PermissionUsage,
  Consent,
  ConsentChange,
  HeldOutput,
  Feedback,
} from "../../../../contracts/aios/aios-contracts"

export type {
  ActionResult,
  Answer,
  AssetsPage,
  DeveloperPage,
  Device,
  Developer,
  EnableRequest,
  Entry,
  ExperienceDetail,
  ExperienceRow,
  Home,
  InboxPreview,
  MarketCard,
  MarketDetail,
  MarketPage,
  MetricBlock,
  MyExperiences,
  OutputBlock,
  OutputSummary,
  PermissionChange,
  PermissionRow,
  PrivacyPage,
  ReaderView,
  Running,
  Story,
  UserSettings,
  Rule,
  Leaf,
  Allow,
  PermissionUsage,
  Consent,
  ConsentChange,
  HeldOutput,
  Feedback,
}

export type Mode = "realtime" | "guardian"
/** 没有屏幕时: what a display output of an Experience becomes on glasses without a screen. */
export type OutputFallbackChoice = NonNullable<ExperienceDetail["when_no_display"]>["options"][number]
export type ExperienceState = "installed" | "enabled" | "running"
export type OutputFormat = OutputSummary["format"]
export type Capability = "camera" | "microphone" | "speaker" | "display" | "imu"

// ---------------------------------------------------------------- inbox (需要你)
type InboxBase = {
  schema_version: "v1alpha"
  item_id: string
  experience: string
  experience_name?: string
  /** System-set: this running Experience needs an answer immediately. */
  urgent?: boolean
  question: string
  detail?: string
  attachments?: string[]
  written_by: "developer" | "agent" | "system"
  created_at: number
  expires_at?: number
  state: "pending" | "answered" | "dismissed" | "expired" | "withdrawn"
}
export type InboxItem =
  | (InboxBase & {kind: "confirm"; confirm: {primary_label: string; secondary_label: string}})
  | (InboxBase & {kind: "choose"; choose: {options: {id: string; label: string}[]; multiple?: boolean}})
  | (InboxBase & {kind: "text"; text?: {placeholder?: string; max_length?: number}})
  | (InboxBase & {kind: "permission"; written_by: "system"; permission: {permission: string}})
  | (InboxBase & {kind: "data_share"; written_by: "system"; data_share: {from_experience: string; what: string}})
  | (InboxBase & {
      kind: "action_approval"
      written_by: "system"
      action_approval: {action_type: string; action_summary: string; risk_level: "low" | "medium" | "high"}
    })
export type InboxKind = InboxItem["kind"]

// ---------------------------------------------------------------- outputs (Reader)
export type Cites = string[]
export type ReportBody = {sections: {heading: string; blocks: OutputBlock[]}[]}
export type TimelineBody = {items: {at: number; title: string; text?: string; cites?: Cites}[]}
export type ListBody = {items: {text: string; done?: boolean; note?: string; cites?: Cites}[]}
export type MetricBody = {
  metrics: {
    label: string
    value: number
    unit?: string
    min?: number
    max?: number
    series?: {at: number; value: number}[]
    cites?: Cites
  }[]
}
export type GalleryBody = {items: {entry_id: string; caption?: string}[]}
export type DocumentBody = {blocks: OutputBlock[]}
type OutputBase = {
  schema_version: "v1alpha"
  title: string
  summary?: string
  period?: {from: number; to: number}
  template_id?: string
}
export type Output =
  | (OutputBase & {format: "report"; body: ReportBody})
  | (OutputBase & {format: "timeline"; body: TimelineBody})
  | (OutputBase & {format: "list"; body: ListBody})
  | (OutputBase & {format: "metric"; body: MetricBody})
  | (OutputBase & {format: "gallery"; body: GalleryBody})
  | (OutputBase & {format: "document"; body: DocumentBody})
/** ReaderView with the output body narrowed by format. */
export type Reader = Omit<ReaderView, "output"> & {output: Output}

export type Confirm = Extract<ActionResult, {needs_confirm: unknown}>["needs_confirm"]

/** The contract's Story block, plus the App block the backend adds for the Apps that ship with AIOS (打开, not 安装). */
export type StoryAppBlock = {
  type: "app"
  app: {id: string; name: string; summary: string; package_name?: string; icon_url?: string}
  note?: string
}
export type StoryBlock = Story["blocks"][number] | StoryAppBlock
/** GET /api/v1/phone/auth/me */
export type Me = {signed_in: false} | {signed_in: true; user: {user_id: string; phone: string; device_id?: string; /** 称呼; null until the person sets one. */ call_name?: string | null}}
/** POST /api/v1/phone/auth/me/name */
export type CallNameResult = {ok: true; call_name: string} | {ok: false; error: {code?: string; message: string}}
/** GET /api/v1/phone/privacy/summary: per installed Experience, what it may use. */
export type PrivacySummary = {
  schema_version: "v1alpha"
  items: {
    slug: string
    name: string
    kind: "experience" | "app"
    permissions: {permission: string; name: string; state: string; last_used_at?: number}[]
  }[]
}
/** One row of GET /api/v1/phone/settings/assistant (design/助手模型配置). */
export type AssistantPackageRow = {
  package_id: string
  display_name: string
  description: string
  available: boolean
  reason: "available" | "credentials_missing" | "probe_pending" | "probe_failed" | string
  is_default: boolean
  /** "provider:voice_id" — only for the sample button; the screen never shows it. */
  voice?: string | null
}
/** GET / PUT /api/v1/phone/settings/assistant: which provider the system assistant uses (and sounds like). */
export type AssistantSettings = {
  schema_version: "v1alpha"
  enabled: boolean
  package_id: string
  selected_package_id: string | null
  effective_package_id: string
  applies: "next_activation" | string
  voice?: string | null
  packages: AssistantPackageRow[]
}
