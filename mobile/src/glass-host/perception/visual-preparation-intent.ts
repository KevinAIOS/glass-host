/**
 * A conservative hint for preparing a frame alongside the existing ASR path.
 * This never starts, stops, or edits an Experience. Reclassify the full current
 * partial/final text on every revision; null withdraws only that sentence's hint.
 */
export type VisualPreparationIntent = "look" | "watch"

const QUOTED_TEXT = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/g
const VISUAL_SCOPE = /眼前|面前|镜头|摄像头|照片|画面|屏幕|你(?:现在)?(?:能)?(?:看到|看见)/
const NON_VISUAL =
  /文案|文章|文本|文字|这句话|这段话|这个词|这个字|代码|程序|函数|文档|说明书|报告|数据|股票|股价|余额|天气|时间|几点|明天|后天|日程|题目|算式|一般步骤|是什么意思|什么原因|怎么改|怎么写|怎么说|声音|音量|有没有哭|有人说话|门铃响/
const NARRATION =
  /(?:他说|她说|别人说|有人说|(?:妈妈|爸爸|老师|朋友|同事|作者).{0,6}(?:说|讲|要求)|说(?:让我|让你|帮我|看到|看见)|只是转述|我只是转述|读这句|念这句|这句台词|我在写需求|这句话(?:怎么|的意思|是|叫)|假设|如果我说|刚才说过|我刚说|我刚才说)/
const OWN_REQUEST = /但我(?:现在)?(?:要|让|想)|不过我(?:现在)?(?:要|让|想)|我是让你|我现在(?:要|让)你|现在请你/g
const UNDECIDED =
  /要不要(?:让你|请你|你)?|是否要(?:让你|请你)|还没决定|没有决定|以后.{0,10}(?:看|盯|观察|照看)|(?:也许|可能)(?:以后|下次|(?:会)?需要你)|(?:明天|后天|改天|下次|待会儿|等会儿|晚点).{0,12}(?:再|才|让|请|帮|看|盯)/
const AUDIO_ONLY = /(?:只|仅)(?:要|用|需要)?(?:听|收音)|听(?:一下|听|着)?.{0,8}(?:声音|哭|说话|门铃)/
// Negation belongs to the immediately following action, not all visual actions
// in the sentence: "不要一直盯着，就看一下" can still prepare a single frame.
const NEGATED_ACTION_PREFIX =
  /(?:不要|不用|不需要|不必|无需|别|停止|取消|不是(?:要|让)?)(?:你|我|帮我|给我|替我|让你|再|继续|持续|一直|现在|先|去|只|在|打开|启动|开|保持|告诉我|回答我|汇报|说|报)*$/
const NEGATED_RESPONSE =
  /(?:别|不要|不用|不需要|不必|无需)(?:再|帮我|给我|现在|马上|立刻)?(?:提醒我|告诉我|通知我|叫我|喊我)/
const WITHDRAWAL =
  /算了|不用了|不需要了|取消(?:了|这个任务|这项任务|当前任务|观察)|(?:别|不要|不用|不需要)(?:再|帮我|持续|继续|一直|先|去)?(?:看|盯|观察|照看|拍)|不(?:看|盯|观察|拍)了|先别开|暂时不开|先不开|查一下这个词|不是(?:看|盯|观察)/

const LOOK_ACTIONS = [
  /(?:帮我|替我|给我)?(?:看一下|看一眼|看看|瞧一下|瞧一眼|瞧瞧|瞅一下|瞅瞅|瞅一眼)/g,
  /(?:帮我|替我|给我)(?:看|瞧|瞅)(?!着|护|好)/g,
  /这(?:个|东西)?是什么/g,
  /(?:眼前|面前|镜头里|画面里).{0,8}(?:有什么|是什么|啥东西)/g,
  /(?:拍(?:一张|张|个)?(?:照片|照)|拍一下)/g,
]
const WATCH_ACTIONS = [
  /(?:持续|一直|继续|实时|接下来)(?:帮我|替我|给我)?(?:看着|看|盯着|盯住|观察|留意)/g,
  /(?:帮我|替我|给我)(?:看着|看好)(?!办)/g,
  /(?:帮我|替我|给我)?(?:盯着|盯住|守着|照看|看护|留意)(?!办)/g,
  /(?:看到|看见).{1,24}?(?:就|再|时|后)?(?:提醒我|告诉我|通知我|叫我|喊我)/g,
  /(?:锅|水|水壶).{0,8}(?:开了|烧开|沸腾).{0,8}(?:提醒我|告诉我|通知我|叫我|喊我)/g,
  /(?:有人|孩子|老人|猫|狗|狗熊).{0,12}(?:走过来|靠近|出现|来了|摔倒|跌倒|跑出来).{0,8}(?:提醒我|告诉我|通知我|叫我|喊我)/g,
  /(?:每(?:隔)?(?:[一二三四五六七八九十百零两半\d]+|几)(?:秒钟?|分钟?)|每隔一会儿).{0,24}(?:眼前|面前|画面|看到|看见)/g,
  /(?:持续|一直|不断).{0,12}(?:汇报|报告|告诉我|说|报).{0,16}(?:眼前|面前|画面|看到|看见)/g,
  /(?:看着我|看我|跟着我|边看边|一边看).{0,24}(?:告诉我|教我|指导|提醒我|下一步|怎么(?:做|弄|修))/g,
]

type Candidate = {kind: VisualPreparationIntent; index: number; end: number; negated: boolean; implicit: boolean}

function candidates(text: string, expressions: RegExp[], kind: VisualPreparationIntent): Candidate[] {
  const found: Candidate[] = []
  for (const [expressionIndex, expression] of expressions.entries()) {
    // matchAll uses a separate iterator and leaves the shared regexp unchanged.
    for (const match of text.matchAll(expression)) {
      const index = match.index
      found.push({
        kind,
        index,
        end: index + match[0].length,
        negated:
          NEGATED_ACTION_PREFIX.test(text.slice(0, index)) || (kind === "watch" && NEGATED_RESPONSE.test(match[0])),
        implicit: kind === "look" && (expressionIndex === 2 || expressionIndex === 3),
      })
    }
  }
  return found
}

export function classifyVisualPreparationIntent(text: string): VisualPreparationIntent | null {
  let current = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(QUOTED_TEXT, "")
    .replace(/[「『“‘"`][\s\S]*$/, "")
    .replace(/\s+/g, "")
  if (!current) return null
  // A direct request after a contrast can supersede a quoted/narrated request.
  // Otherwise discussing another person's sentence must not open the camera.
  const ownRequests = Array.from(current.matchAll(OWN_REQUEST))
  const own = ownRequests[ownRequests.length - 1]
  if (own) current = current.slice(own.index)
  if (NARRATION.test(current) || UNDECIDED.test(current) || AUDIO_ONLY.test(current)) return null
  if (!VISUAL_SCOPE.test(current) && NON_VISUAL.test(current)) return null

  const all = [...candidates(current, LOOK_ACTIONS, "look"), ...candidates(current, WATCH_ACTIONS, "watch")]
  const found = all.filter(
    (candidate) =>
      !candidate.negated &&
      !WITHDRAWAL.test(current.slice(candidate.end)) &&
      // "不要看一下这是什么" must not regain a hint from the nested "这是什么".
      !(
        candidate.implicit &&
        all.some(
          (denied) =>
            denied.negated &&
            denied.index < candidate.index &&
            !all.some(
              (direct) =>
                !direct.negated && !direct.implicit && direct.index > denied.index && direct.index < candidate.index,
            ),
        )
      ),
  )
  if (!found.length) return null
  const requests = found.filter(
    (candidate) =>
      candidate.kind !== "look" ||
      !found.some((watch) => watch.kind === "watch" && watch.index <= candidate.index && watch.end > candidate.index),
  )
  // The latest unnegated request decides whether to prepare a single frame or
  // an observation source. Earlier ASR words never create a second task.
  requests.sort((left, right) => right.index - left.index || (left.kind === "watch" ? -1 : 1))
  return requests[0]!.kind
}
