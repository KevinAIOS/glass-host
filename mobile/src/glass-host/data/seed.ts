/**
 * Fake-data seed for the AIOS Hub, written from the design (原型 112 页 + 生成脚本).
 * Contract fixtures (fixtures/contract) are reused as-is where they cover a case;
 * everything else follows the design's example content, which the delivery doc
 * marks as 示意 (placeholder content to be replaced by the content team).
 *
 * Where the design's pages disagree with each other, 我的 Experience wins
 * (e.g. 实时翻译 is a guardian everywhere), see lanes/E-决策记录.md.
 */
import meetingDetail from "./fixtures/contract/phone/detail/meeting-notes.json"
import shoppingDetail from "./fixtures/contract/phone/detail/shopping-guard.json"
import personalityReader from "./fixtures/contract/phone/reader/personality-with-deleted.json"
import interruptSettings from "./fixtures/contract/interrupt/settings/design-three-rules.json"
import heldPrice from "./fixtures/contract/interrupt/held/meeting-display-only.json"
import askDecision from "./fixtures/contract/inbox/item/confirm-decision.json"
import askAlbum from "./fixtures/contract/inbox/item/choose-album.json"
import askMic from "./fixtures/contract/inbox/item/permission-mic.json"
import askTitle from "./fixtures/contract/inbox/item/text-title.json"
import askData from "./fixtures/contract/inbox/item/data-share.json"
import askAction from "./fixtures/contract/inbox/item/action-approval.json"
import type {Capability, Entry, InboxItem, Mode, Output, PermissionRow, UserSettings} from "./types"

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

export type SeedPermission = Omit<PermissionRow, "last_used_at"> & {last_used_ago?: number; requires?: boolean}
export type SeedExperience = {
  slug: string
  name: string
  mode: Mode
  productId: string
  developerId: string
  summary: string
  categories: string[]
  description: string
  installed: boolean
  enabled?: boolean
  running?: {minutesAgo: number; statusLine: string}
  trigger?: string
  wakesWhen?: string[]
  reminders?: string[]
  /** Market 详情里的提醒策略和产出，各带一行说明 */
  marketReminders?: [string, string][]
  marketOutputs?: [string, string][]
  marketPermissions?: [string, string][]
  keepRate?: number
  permissions?: SeedPermission[]
  requires?: Capability[]
  /** Needs the glasses to be connected to do anything (shows 等眼镜回来 when they are not). */
  needsGlasses?: boolean
  sharesWithDeveloper?: boolean
  /** 状态行（详情页标题下）when enabled / installed */
  idleLine?: string
  uninstallNote?: string
}
const P = (
  permission: string,
  name: string,
  purpose: string,
  state: PermissionRow["state"],
  extra: Partial<SeedPermission> = {},
): SeedPermission => ({permission: `aios.permission.${permission}`, name, purpose, state, ...extra})

const meetingPermissions = (meetingDetail.permissions as PermissionRow[]).map(({last_used_at, ...p}) => ({
  ...p,
  ...(last_used_at ? {last_used_ago: 26 * MIN} : {}),
  requires: p.permission === "aios.permission.microphone",
}))

export const developers = [
  {
    developer_id: "dev_aios",
    name: "AIOS",
    verified: true,
    bio: "官方 · 眼镜和这个 App 都是我们做的\n官方出的几个 Experience，平时最常用的都在这里。",
  },
  {
    developer_id: "dev_lumenlabs",
    name: "LumenLabs",
    verified: false,
    bio: "也做眼镜 · Lumen Air 是他们的\n做眼镜的团队，顺手写了几个跟拍照、看字有关的 Experience。",
  },
  {
    developer_id: "dev_wenzhou_lab",
    name: "Wenzhou Lab",
    verified: false,
    bio: "独立开发者\n做厨房和吃饭时用得上的小东西，想让你的手从手机上腾出来。",
  },
  {developer_id: "dev_openroad", name: "OpenRoad", verified: false, bio: "独立开发者\n做出门在外用得上的 Experience。"},
]

export const experiences: SeedExperience[] = [
  // ------------------------------------------------------------ realtime
  {
    slug: "meeting-notes",
    name: "会议理解",
    mode: "realtime",
    productId: "prd_meet01",
    developerId: "dev_aios",
    summary: "开完会，纪要已经写好了",
    categories: ["办公"],
    description: meetingDetail.description,
    installed: true,
    enabled: true,
    running: {minutesAgo: 48, statusLine: "正在转录这场会议 · 已记录 3 个决定"},
    reminders: meetingDetail.reminders,
    marketReminders: [
      ["检测到专有名词时为你讲解", ""],
      ["有人提到你名字时提醒你", ""],
      ["超过 60 分钟时提醒你休息", ""],
    ],
    marketOutputs: [
      ["这场会议的时间线", "谁在什么时候说了什么，会后能回看"],
      ["纪要与待办", "一份 Report 和一张清单"],
    ],
    marketPermissions: [
      ["麦克风", "听这场会。只在它工作的时候"],
      ["日历", "知道你什么时候开会"],
    ],
    keepRate: 92,
    permissions: meetingPermissions,
    requires: ["microphone"],
    idleLine: "关着 · 打开之后，开会时它才会开始听",
  },
  {
    slug: "social-assist-live",
    name: "社交辅助",
    mode: "realtime",
    productId: "prd_social02",
    developerId: "dev_aios",
    summary: "想不起对方是谁的时候，悄悄提醒你",
    categories: ["社交"],
    description: "你和人说话时它在旁边听，想不起对方是谁的时候，在眼镜上悄悄提醒你。",
    installed: true,
    permissions: [P("microphone", "麦克风", "听见你们在聊什么", "allowed", {requires: true})],
    requires: ["microphone"],
    needsGlasses: true,
  },
  {
    slug: "flight-helper",
    name: "航班助手",
    mode: "realtime",
    productId: "prd_flt01",
    developerId: "dev_aios",
    summary: "登机口变了第一时间告诉你",
    categories: ["出行"],
    description: "出发当天它盯着你的航班，登机口变了、延误了，第一时间在眼镜上告诉你。",
    installed: true,
    permissions: [P("calendar", "日历", "知道你哪天飞", "allowed"), P("location", "位置", "知道你到机场了没有", "allowed")],
  },
  {
    slug: "home-cook",
    name: "会做饭的人",
    mode: "realtime",
    productId: "prd_cook01",
    developerId: "dev_wenzhou_lab",
    summary: "看着你切菜，下一步先说出来",
    categories: ["生活"],
    description: "火大了会提醒你，该放盐的时候说一声。你不用问它，也不用记菜谱。",
    installed: false,
    marketReminders: [
      ["火大了提醒你", "不用一直盯着锅"],
      ["该放盐的时候说一声", ""],
      ["按菜谱的步骤", "下一步要做什么，提前说"],
    ],
    marketOutputs: [
      ["这顿饭的时间线", "什么时候下锅、什么时候翻面，做完能回看"],
      ["做过的菜", "攒成一本，下次照着来"],
    ],
    marketPermissions: [
      ["摄像头", "看你在做什么。只在它工作的时候"],
      ["扬声器", "把下一步说给你听"],
    ],
    reminders: ["火大了提醒你", "该放盐的时候说一声", "按菜谱的步骤"],
    keepRate: 87,
    permissions: [
      P("camera", "眼镜摄像头", "看你在做什么", "never_requested", {requires: true}),
      P("speaker", "扬声器", "把下一步说给你听", "allowed"),
    ],
    requires: ["camera"],
    needsGlasses: true,
    idleLine: "开着 · 你开始做饭时它会自己出现",
  },
  {
    slug: "fire-watch",
    name: "火候",
    mode: "realtime",
    productId: "prd_fire01",
    developerId: "dev_wenzhou_lab",
    summary: "该翻面了它会说一声",
    categories: ["生活"],
    description: "它看着锅里的东西，该翻面、该出锅的时候说一声。",
    installed: false,
    requires: ["camera"],
    needsGlasses: true,
  },
  {
    slug: "read-aloud",
    name: "读给我听",
    mode: "realtime",
    productId: "prd_read01",
    developerId: "dev_aios",
    summary: "看到的字念给你听",
    categories: ["无障碍"],
    description: "看到菜单、路牌、说明书上的字，它念给你听。",
    installed: false,
    requires: ["camera", "speaker"],
    needsGlasses: true,
  },
  {
    slug: "sign-translate",
    name: "手语翻译",
    mode: "realtime",
    productId: "prd_sign01",
    developerId: "dev_lumenlabs",
    summary: "把手语译成字",
    categories: ["无障碍"],
    description: "对方打手语时，它把意思译成字显示在眼镜上。",
    installed: false,
    requires: ["camera", "display"],
    needsGlasses: true,
  },
  {
    slug: "color-tell",
    name: "颜色告诉我",
    mode: "realtime",
    productId: "prd_color01",
    developerId: "dev_lumenlabs",
    summary: "不确定的时候问一句",
    categories: ["无障碍"],
    description: "分不清颜色的时候问一句，它告诉你眼前是什么颜色。",
    installed: false,
    requires: ["camera"],
    needsGlasses: true,
  },
  {
    slug: "text-zoom",
    name: "字放大",
    mode: "realtime",
    productId: "prd_zoom01",
    developerId: "dev_lumenlabs",
    summary: "看不清的时候",
    categories: ["无障碍"],
    description: "看不清的小字，它放大了显示在眼镜上。",
    installed: false,
    requires: ["camera", "display"],
    needsGlasses: true,
  },
  {
    slug: "sign-reader",
    name: "路牌都认得",
    mode: "realtime",
    productId: "prd_signr01",
    developerId: "dev_openroad",
    summary: "看到什么它译什么",
    categories: ["学习"],
    description: "路牌、菜单、告示，看到什么它译什么。",
    installed: false,
    requires: ["camera"],
    needsGlasses: true,
  },
  // ------------------------------------------------------------ guardian
  {
    slug: "gesture-frame",
    name: "手势取景",
    mode: "guardian",
    productId: "prd_gesture01",
    developerId: "dev_lumenlabs",
    summary: "用手在眼前框一下就拍照",
    categories: ["生活"],
    description: "用手在眼前框一下，它就把那一幕存下来。不需要你打开，也不会一直录。",
    installed: true,
    enabled: true,
    trigger: "用手在眼前框一下",
    wakesWhen: ["用手在眼前框一下"],
    permissions: [P("camera", "眼镜摄像头", "把你框住的那一幕存下来", "allowed", {requires: true, last_used_ago: 5 * HOUR})],
    requires: ["camera"],
    needsGlasses: true,
    idleLine: "关着 · 打开之后它才会守候",
    uninstallNote: "它存下的 23 张照片会留在 Assets 里，给它的授权会一起收回。",
  },
  {
    slug: "live-translate",
    name: "实时翻译",
    mode: "guardian",
    productId: "prd_trans01",
    developerId: "dev_aios",
    summary: "听到外语，译文自己出现",
    categories: ["学习"],
    description: "看到或听到外语时它自己醒来，把译文显示在眼镜上。",
    installed: true,
    enabled: true,
    trigger: "看到外语时",
    wakesWhen: ["看到外语时", "听到外语时"],
    permissions: [
      P("camera", "眼镜摄像头", "看见路牌和菜单上的字", "allowed", {requires: true}),
      P("microphone", "麦克风", "听见对方说的外语", "allowed", {last_used_ago: 3 * HOUR}),
    ],
    requires: ["camera"],
    needsGlasses: true,
  },
  {
    slug: "social-assist",
    name: "社交辅助",
    mode: "guardian",
    productId: "prd_social01",
    developerId: "dev_aios",
    summary: "认出见过的人，悄悄提醒你",
    categories: ["社交"],
    description: "遇到见过的人时它自己醒来，在你想不起对方是谁的时候悄悄提醒你。",
    installed: true,
    enabled: true,
    trigger: "遇到见过的人",
    wakesWhen: ["遇到见过的人"],
    permissions: [P("microphone", "麦克风", "听见你们在聊什么", "never_requested", {requires: true})],
    requires: ["microphone"],
    needsGlasses: true,
  },
  {
    slug: "life-journal",
    name: "Life Journal",
    mode: "guardian",
    productId: "prd_journal01",
    developerId: "dev_aios",
    summary: "每天夜里替你记一笔",
    categories: ["生活"],
    description: "每天夜里它把这一天整理成几段话，每周写一份回顾。",
    installed: true,
    enabled: true,
    trigger: "每天夜里",
    wakesWhen: ["每天 23:00"],
    permissions: [P("location", "位置", "记下你今天去过哪里", "allowed")],
  },
  {
    slug: "shopping-guard",
    name: shoppingDetail.name,
    mode: "guardian",
    productId: "prd_shop01",
    developerId: shoppingDetail.developer.developer_id,
    summary: "拿起商品犹豫时帮你比价",
    categories: shoppingDetail.categories,
    description: shoppingDetail.description,
    installed: true,
    enabled: true,
    trigger: "进店时",
    wakesWhen: shoppingDetail.wakes_when,
    reminders: shoppingDetail.reminders,
    permissions: shoppingDetail.permissions as PermissionRow[],
    requires: ["camera"],
    needsGlasses: true,
    sharesWithDeveloper: shoppingDetail.shares_with_developer,
  },
  {
    slug: "foreign-hint",
    name: "陌生语言提示",
    mode: "guardian",
    productId: "prd_hint01",
    developerId: "dev_openroad",
    summary: "听到听不懂的话时提醒你",
    categories: ["学习"],
    description: "身边有人说你听不懂的语言时，它提醒你可以打开翻译。",
    installed: true,
    trigger: "听到陌生语言时",
    wakesWhen: ["听到陌生语言时"],
    permissions: [P("microphone", "麦克风", "听出身边是什么语言", "allowed")],
  },
  {
    slug: "fitness-coach",
    name: "健身陪练",
    mode: "guardian",
    productId: "prd_fit01",
    developerId: "dev_openroad",
    summary: "进健身房时陪你练",
    categories: ["生活"],
    description: "你进健身房时它醒来，帮你数组数、提醒休息。",
    installed: true,
    trigger: "进健身房时",
    wakesWhen: ["进健身房时"],
    permissions: [P("location", "位置", "知道你到健身房了", "allowed")],
  },
  {
    slug: "wayfinding",
    name: "认路",
    mode: "guardian",
    productId: "prd_way01",
    developerId: "dev_openroad",
    summary: "到路口说一声该往哪走",
    categories: ["无障碍"],
    description: "导航时到了路口，它说一声该往哪走。",
    installed: false,
    trigger: "到路口时",
    wakesWhen: ["导航中到路口时"],
    permissions: [P("location", "位置", "知道你走到哪了", "never_requested", {requires: true})],
  },
  {
    slug: "step-alert",
    name: "前面有台阶",
    mode: "guardian",
    productId: "prd_step01",
    developerId: "dev_lumenlabs",
    summary: "路面有变化就说一声",
    categories: ["无障碍"],
    description: "前面有台阶、坑洼时，它提前说一声。",
    installed: false,
    trigger: "路面有变化时",
    requires: ["camera"],
    needsGlasses: true,
  },
  {
    slug: "crowd-alert",
    name: "人多的时候",
    mode: "guardian",
    productId: "prd_crowd01",
    developerId: "dev_openroad",
    summary: "前面拥挤会提前说一声",
    categories: ["无障碍"],
    description: "前面人多拥挤的时候，它提前告诉你。",
    installed: false,
    trigger: "前面拥挤时",
    requires: ["camera"],
    needsGlasses: true,
  },
  {
    slug: "home-dishes",
    name: "家里的菜",
    mode: "guardian",
    productId: "prd_dish01",
    developerId: "dev_wenzhou_lab",
    summary: "做过的菜攒成一本",
    categories: ["生活"],
    description: "你做完一道菜，它把步骤攒起来，下回照着来就行。",
    installed: false,
    trigger: "做完一道菜时",
  },
]

/** Home order for 守候中 (the design lists them in this order). */
export const guardianOrder = [
  "gesture-frame",
  "live-translate",
  "social-assist",
  "life-journal",
  "shopping-guard",
  "foreign-hint",
  "fitness-coach",
]
/** Market 首页的推荐顺序 */
export const marketOrder = ["meeting-notes", "live-translate", "wayfinding", "step-alert", "color-tell", "sign-translate", "crowd-alert", "text-zoom"]
/** 首页空态「可以先装上」 */
export const starterSlugs = ["live-translate", "gesture-frame", "meeting-notes"]
export const categories = ["办公", "生活", "无障碍", "学习", "社交"]

/**
 * 专题的内容就是契约里的块列表（phone/v1alpha Story）：标题、段落、Experience
 * 顺着排。页面从里面读出结构——第一个 Experience 是头图的主角，每个标题开一组。
 * `slug` 在这里是占位，FakePhoneApi 换成整张卡。
 */
export const story = {
  schema_version: "v1alpha" as const,
  story_id: "sty_watchthepot",
  title: "让它替你看着锅",
  subtitle: "第一次做的菜，也不用一直盯着菜谱",
  blocks: [
    {type: "paragraph" as const, text: "第一次做一道菜，最烦的不是不会做，是一边看着锅一边还要腾手翻手机。下面这几个替你盯着。"},
    {type: "heading" as const, text: "替你看着火"},
    {type: "paragraph" as const, text: "它们看你手上在做什么，该翻面、该放盐的时候说一声。你的手不用离开锅。"},
    {type: "experience" as const, slug: "home-cook"},
    {type: "experience" as const, slug: "fire-watch"},
    {type: "heading" as const, text: "下次还想做"},
    {type: "paragraph" as const, text: "做完了自己攒起来，下回照着来就行。"},
    {type: "experience" as const, slug: "home-dishes"},
  ],
}

// ------------------------------------------------------------------ 需要你
type SeedAsk = {item: InboxItem; preview?: string; minutesAgo: number}
const ask = (raw: unknown, minutesAgo: number, preview?: string, patch: Partial<InboxItem> = {}): SeedAsk => ({
  item: {...(raw as InboxItem), ...patch} as InboxItem,
  minutesAgo,
  preview,
})
export const inbox: SeedAsk[] = [
  ask(askDecision, 12, "刚才那段要记成决定吗？"),
  ask(askAlbum, 60),
  ask(askMic, 120, "社交辅助要听见当前对话"),
  ask(askTitle, 180),
  ask(askData, 240),
  ask(askAction, 300),
]
/** Arrives when 会议理解 is stopped from the home card (AHomeStopped shows it on top). */
export const afterStopAsk = ask(askDecision, 0, "刚才那段要记成决定吗？", {item_id: "ask_dec002"} as Partial<InboxItem>)

export const nearbyFood = {slug: "nearby-food", name: "附近吃的"}
export const extraNames: Record<string, string> = {"nearby-food": "附近吃的", "shopping-helper": "购物守护"}

// ------------------------------------------------------------------ 刚刚发生
export const recent = [
  {text: "记了一条：周四跟进 IA 有没有冻结", meta: "会后跟进", minutesAgo: 20},
  {text: "写了一份纪要", meta: "会议理解", minutesAgo: 60, outputId: "out_rev0001"},
  {text: "认出 23 个人，只打扰了你 1 次", meta: "社交辅助", minutesAgo: 6 * 60, today: true},
]

// ------------------------------------------------------------------ Assets
type SeedOutput = {
  output_id: string
  experience: {slug: string; name: string}
  /** Minutes before now. */
  ago: number
  summary?: string
  output: Output
}
const entry = (e: Partial<Entry> & {entry_id: string; kind: Entry["kind"]}, ago: number) => ({e, ago})
export const materials = [
  entry({entry_id: "ent_evt101", kind: "event", written_by: "system", event: {schema_version: "v1alpha", event_id: "evt_m101", subscription_id: "decision-made", kind: "semantic", occurred_at: 0, delivered_at: 0, confidence: 0.86, description: "会上说定：周四之前把 IA 冻结，之后只改视觉"}}, 70),
  entry({entry_id: "ent_evd101", kind: "evidence", written_by: "developer", tags: ["会议"], evidence: {schema_version: "v1alpha", event_id: "evt_m101", kind: "transcript", captured_at: 0, text: "那就这么定：周四之前把 IA 冻掉，之后只改视觉。"}}, 70),
  entry({entry_id: "ent_evd102", kind: "evidence", written_by: "developer", tags: ["会议"], evidence: {schema_version: "v1alpha", event_id: "evt_m102", kind: "transcript", captured_at: 0, text: "设备卡我觉得还是用海报态，往下滑再折叠。"}}, 90),
  entry({entry_id: "ent_note101", kind: "note", written_by: "agent", text: "Kevin 主张先画再定；另两位同意，没有反对意见。"}, 75),
  entry({entry_id: "ent_evd103", kind: "evidence", written_by: "developer", tags: ["会议"], evidence: {schema_version: "v1alpha", event_id: "evt_m103", kind: "transcript", captured_at: 0, text: "Market 要不要单独占一个 tab，我们下次再聊。"}}, 80),
]
const meet = {slug: "meeting-notes", name: "会议理解"}
const journal = {slug: "life-journal", name: "Life Journal"}
export const outputs: SeedOutput[] = [
  {
    output_id: "out_rev0001",
    experience: meet,
    ago: 60,
    output: {
      schema_version: "v1alpha",
      format: "report",
      title: "设计评审纪要",
      body: {
        sections: [
          {
            heading: "概要",
            blocks: [
              {type: "paragraph", text: "这场会把 IA 的范围定了下来：周四之前冻结结构，之后只改视觉。争议集中在设备卡该多高。", cites: ["ent_evt101", "ent_evd101"]},
            ],
          },
          {
            heading: "定下来的",
            blocks: [
              {
                type: "bullets",
                items: [
                  {text: "周四前冻结 IA，之后只改视觉", cites: ["ent_evd101"]},
                  {text: "设备卡用海报态，滚动后折叠", cites: ["ent_evd102"]},
                  {text: "「我的 Experience」入口放页面底部"},
                ],
              },
            ],
          },
          {
            heading: "还没定的",
            blocks: [{type: "bullets", items: [{text: "Market 要不要占一个 tab", cites: ["ent_evd103"]}, {text: "实时 Experience 能不能同时开多个"}]}],
          },
          {heading: "谁说了什么", blocks: [{type: "paragraph", text: "Kevin 主张先画再定，把白板上那版结构定了下来，周四之前冻结；另两位同意，没有反对意见。", cites: ["ent_note101"]}]},
        ],
      },
    },
  },
  {
    output_id: "out_lst0001",
    experience: meet,
    ago: 62,
    summary: "5 条",
    output: {
      schema_version: "v1alpha",
      format: "list",
      title: "待办",
      body: {
        items: [
          {text: "把 IA 冻结", note: "周四 · Kevin", cites: ["ent_evd101"]},
          {text: "重画 Assets 页", note: "本周内 · 你"},
          {text: "确认实时能不能同时开多个", note: "等工程回复"},
          {text: "删掉过程稿", note: "随时"},
          {text: "统一入口命名", note: "已完成 · 今天", done: true},
        ],
      },
    },
  },
  {
    output_id: "out_tml0001",
    experience: meet,
    ago: 63,
    summary: "12 条",
    output: {
      schema_version: "v1alpha",
      format: "timeline",
      title: "这场会议",
      body: {
        items: [
          {at: -145, title: "开始听这场会议"},
          {at: -123, title: "记了一条：周四跟进 IA 有没有冻结", cites: ["ent_evd101"]},
          {at: -120, title: "查了日历，确认了参会人", text: "它做了什么：读了你的日历，把「设计评审」标记成当前会议\n它没有留下：参会人的脸和名字不会存在设备上"},
          {at: -116, title: "在眼镜上提醒你回到议程"},
          {at: -60, title: "写完纪要，停止听", cites: ["ent_note101"]},
        ],
      },
    },
  },
  {
    output_id: "out_gal0001",
    experience: meet,
    ago: 113,
    summary: "15 张",
    output: {
      schema_version: "v1alpha",
      format: "gallery",
      title: "会上的白板",
      body: {items: Array.from({length: 15}, (_, i) => ({entry_id: `ent_img2${String(i).padStart(2, "0")}`, caption: i < 6 ? "13:40–14:10" : "14:10–15:05"}))},
    },
  },
  {
    output_id: "out_doc0001",
    experience: journal,
    ago: 16 * 60 + 30,
    output: {
      schema_version: "v1alpha",
      format: "document",
      title: "这一周",
      body: {
        blocks: [
          {type: "paragraph", text: "这一周我大部分时间在改 Hub 的信息架构。最费劲的不是画，是每次以为定了、画出来又发现不成立。"},
          {type: "paragraph", text: "周三下午在美术馆待了两个小时，光线很好。"},
          {type: "paragraph", text: "开会时把白板拍下来其实比记笔记快。"},
        ],
      },
    },
  },
  {
    output_id: "out_met0001",
    experience: journal,
    ago: 16 * 60 + 31,
    output: {
      schema_version: "v1alpha",
      format: "metric",
      title: "这一周的时间",
      summary: "7 天",
      body: {
        metrics: [
          {
            label: "这一周戴着的时间",
            value: 37.5,
            unit: "小时",
            series: [5.1, 6.5, 3.7, 7.7, 8.3, 0, 0].map((value, i) => ({at: i, value})),
          },
          {label: "比上周多", value: 4.2, unit: "小时"},
          {label: "每天平均", value: 5.4, unit: "小时"},
          {label: "最长一次连续", value: 190, unit: "分钟"},
          {label: "没戴的天数", value: 2, unit: "天"},
        ],
      },
    },
  },
  {
    output_id: "out_doc0002",
    experience: {slug: "notes", name: "你记的"},
    ago: 21 * 60,
    output: {schema_version: "v1alpha", format: "document", title: "周四跟进 IA", body: {blocks: [{type: "paragraph", text: "周四上午看一下 IA 有没有冻结，没有的话拉一个短会。"}]}},
  },
  {
    output_id: "out_gal0002",
    experience: {slug: "live-translate", name: "实时翻译"},
    ago: 5 * 60,
    summary: "4 张",
    output: {schema_version: "v1alpha", format: "gallery", title: "今天译过的路牌", body: {items: Array.from({length: 4}, (_, i) => ({entry_id: `ent_img30${i}`}))}},
  },
  {
    output_id: "out_gal0003",
    experience: journal,
    ago: 16 * 60 + 32,
    summary: "8 张",
    output: {schema_version: "v1alpha", format: "gallery", title: "这一周你去过的地方", body: {items: Array.from({length: 8}, (_, i) => ({entry_id: `ent_img40${i}`}))}},
  },
  {
    output_id: "out_gal0004",
    experience: {slug: "camera", name: "相机"},
    ago: 5 * DAY / MIN,
    summary: "12 张",
    output: {schema_version: "v1alpha", format: "gallery", title: "米兰街头", body: {items: Array.from({length: 12}, (_, i) => ({entry_id: `ent_img5${String(i).padStart(2, "0")}`}))}},
  },
  {
    output_id: personalityReader.output_id,
    experience: personalityReader.experience,
    ago: 2 * DAY / MIN,
    output: personalityReader.output as Output,
  },
]
export const personalityCited = personalityReader.cited as Record<string, Entry | null>

// ------------------------------------------------------------------ settings, apps, account
export const interrupt = interruptSettings as UserSettings
/** 刚才没打扰你的（闸门挡下的提醒） */
export const held = [
  {...heldPrice, experience: "shopping-guard", minutesAgo: 40},
  {output_ref: "utt_trans01", experience: "live-translate", text: "路牌上写的是「单行道，请勿驶入」", channel: "display_and_voice", outcome: "suppressed", reason: "user_rule", rule_id: "rul_driving", minutesAgo: 95},
  {output_ref: "utt_meet001", experience: "meeting-notes", text: "这场会已经开了 60 分钟", channel: "voice", outcome: "display_only", reason: "user_rule", rule_id: "rul_meeting", minutesAgo: 12},
]
export const account = {name: "Kevin", email: "kevin@example.com", initial: "K"}

export type SeedApp = {id: string; name: string; summary: string; category: string; recent?: boolean; isNew?: boolean; installed: boolean; developerId?: string; permissions?: [string, string][]; keepRate?: number; description?: string; packageName?: string; /** bundled / host: ships with AIOS; local: the user installed it themselves (can be uninstalled). */ source?: string; dependencies?: string[]; /** The product icon, absolute; missing = draw the coloured tile. */ iconUrl?: string}
const app = (id: string, name: string, summary: string, category: string, extra: Partial<SeedApp> = {}): SeedApp => ({
  id,
  name,
  summary,
  category,
  installed: true,
  ...extra,
})
export const apps: SeedApp[] = [
  app("nearby-food", "附近吃的", "按你的位置找吃的", "生活", {recent: true, permissions: [["位置", "找你附近的店"], ["日历", "避开你有会的时间段"]]}),
  app("taxi", "打车", "叫一辆车", "生活", {recent: true}),
  app("video", "视频", "看视频", "生活", {recent: true}),
  app("takeout", "外卖", "点了送到家", "生活", {recent: true}),
  app("calendar", "日历", "今天的安排", "办公"),
  app("dictionary", "词典", "查词、整句翻译", "办公"),
  app("delivery", "快递", "包裹到哪了", "办公"),
  app("maps", "地图", "去哪都认得路", "生活"),
  app("shop", "电商", "买东西", "生活"),
  app("weather", "天气", "今天要不要带伞", "生活"),
  app("bank", "银行", "看看余额", "生活"),
  app("fitness", "健身", "记录运动", "生活"),
  app("news", "新闻", "今天发生了什么", "社交"),
  app("podcast", "播客", "听点什么", "社交"),
  app("stocks", "股票", "行情", "学习"),
  app("flights", "航班", "航班动态", "学习"),
  app("photos", "相册", "眼镜拍的照片", "系统"),
  app("files", "文件", "手机里的文件", "系统"),
  app("clock", "时钟", "闹钟和计时", "系统"),
  app("help", "帮助", "怎么用眼镜", "系统"),
  app("teleprompter", "提词器", "稿子在眼镜上滚", "新来的", {installed: false, isNew: true}),
  app("bus", "公交", "下一班还有几分钟", "新来的", {installed: false, isNew: true}),
  app("sign", "手语", "把手语译成字", "新来的", {installed: false, isNew: true}),
  app("booking", "订位", "挑餐厅、订位子", "生活", {
    installed: false,
    developerId: "dev_wenzhou_lab",
    keepRate: 74,
    description: "看得到还剩哪些时段，订完自动记进日历。",
    permissions: [
      ["位置", "找你附近的店"],
      ["日历", "把订好的时间写进去"],
    ],
  }),
  app("what-to-eat", "今天吃什么", "没主意的时候按一下", "生活", {installed: false}),
  app("photo-translate", "拍照翻译", "拍下来就译", "学习", {installed: false}),
]
export const appCategories = ["办公", "生活", "社交", "学习", "系统"]

/** 隐私：按能力列出谁在用（D1 的使用记录）。 */
export const privacy = [
  {
    capability: "麦克风",
    lastUsed: "14:22",
    users: [
      {slug: "meeting-notes", name: "会议理解", kind: "Experience", usage: "正在用", inUse: true},
      {slug: "live-translate", name: "实时翻译", kind: "Experience", usage: "今天用过 6 次"},
      {slug: "read-aloud", name: "读给我听", kind: "Experience", usage: "昨天"},
    ],
  },
  {
    capability: "位置",
    lastUsed: "12:40",
    users: [
      {slug: "nearby-food", name: "附近吃的", kind: "App", usage: "仅在它工作时"},
      {slug: "wayfinding", name: "认路", kind: "Experience", usage: "今天用过 3 次"},
    ],
  },
  {
    capability: "摄像头",
    lastUsed: "09:12",
    users: [{slug: "gesture-frame", name: "手势取景", kind: "Experience", usage: "今天用过 2 次"}],
  },
]

export const firmware = {current: "1.4.2", latest: "1.5.0", sizeMb: 86, notes: ["手势识别更准，戴着手套也能框", "断开后重连快了一倍", "夜里的提醒更安静"]}
