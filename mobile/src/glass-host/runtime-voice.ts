import type {FormalOutput} from "../../../aios/packages/runtime-client/src/index"

/** `displayed`: the interrupt gate said display_only, so the text was shown and never spoken. */
export type PlaybackState = "streaming" | "queued" | "playing" | "completed" | "interrupted" | "failed" | "skipped" | "displayed"
export type PlaybackRecord = {id: string; sessionId: string; outputId: string; sequence: number; state: PlaybackState; updatedAt: number}
export type VoicePlaybackStore = {load(): unknown; save(records: PlaybackRecord[]): void}
export type FirstSpeechSegmentPolicy = "short" | "legacy"
export type VoicePlaybackResult = {state: string; ttsMs?: number; durationMs?: number}
export type VoicePlaybackTiming = {outputId: string; ttsMs?: number; durationMs?: number;
  phase?: "first_text" | "first_segment_queued"; timestampMs?: number; characters?: number;
  sessionId?: string; runId?: string | null; monotonicMs?: number}
export type VoiceSentencePlayer = {
  prepare(token: string): void
  speak(text: string, token: string): Promise<VoicePlaybackResult>
  cancel(): void
  /** Optional diagnostics only; failures must never change playback. */
  trace?(value: {token: string; outputId: string; runId: string | null; sessionId: string; isAck: boolean}): void
  /** Optional short cue under its own prepared token; any later prepare() cancels it. */
  earcon?(kind: string, token: string): Promise<VoicePlaybackResult>
  /** append resolves at PCM EOF; finish resolves only after the shared player drains. */
  stream?: {
    append(text: string, token: string): Promise<VoicePlaybackResult>
    finish(token: string): Promise<VoicePlaybackResult>
  }
}
type OutputBuffer = {text: string; consumed: number; complete: boolean; priority: number; firstChunkQueued: boolean; firstTextObserved: boolean
  runId: string | null; sessionId: string; activityId: string | null; outputId: string}
type Sentence = {key: string; text: string; priority: number; first?: boolean}
/** Who is about to speak (对话路由 §6): a cue and/or a short name before the first sentence. */
export type SpeechAnnouncement = {earcon?: string | null; name?: string | null}
export type AnnouncementTarget = {sessionId: string; activityId: string | null; outputId: string}
const MAX_PENDING_OUTPUTS = 16
const MAX_QUEUED_SENTENCES = 64
/** Replayed output younger than this, never played on this phone, is still spoken (Issues #6). */
export const FRESH_REPLAY_MS = 120_000
const FRESH_REPLAY_SKEW_MS = 30_000
const terminal = (state: PlaybackState) => ["completed", "interrupted", "failed", "skipped", "displayed"].includes(state)
const keyFor = (output: FormalOutput) => `${output.session_id}/${output.output_id}`
const SPOKEN_NUMBER = "(?:[+-]?(?:\\d+(?:[.,:/+\\-=]\\d+)*(?:\\.(?=[eE]|$))?|\\.\\d+)(?:[eE][+-]?\\d+)?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九]+)?)"
const SPOKEN_NUMBER_PATTERN = new RegExp(SPOKEN_NUMBER, "gu")
const QUANTITY_PATTERN = (() => {
  const units = ["平方米", "平方公里", "立方米", "千瓦时", "毫秒", "秒钟", "分钟", "小时", "摄氏度", "华氏度", "公斤", "千克", "毫克", "克", "公里", "千米", "厘米", "毫米", "米", "毫升", "升", "千瓦", "瓦", "美元", "人民币", "元", "块", "角", "分", "亿", "万", "千", "百", "十", "个", "次", "件", "岁", "年", "月", "日", "天", "周", "点", "度", "倍", "秒", "吨", "伏", "安", "赫兹", "兆赫", "吉赫", "℃", "°C", "°F", "ms", "s", "min", "h", "kg", "mg", "g", "km", "cm", "mm", "m", "mL", "L", "kWh", "kW", "W", "GHz", "MHz", "Hz", "TB", "GB", "MB", "KB", "Mbps", "MB/s", "%", "％"]
  const prefixes = [...new Set(units.flatMap(unit => Array.from({length: unit.length - 1}, (_, index) => unit.slice(0, index + 1))))]
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const unit = units.sort((a, b) => b.length - a.length).map(escape).join("|")
  const partialUnit = prefixes.sort((a, b) => b.length - a.length).map(escape).join("|")
  return new RegExp(`${SPOKEN_NUMBER}[ \\t]*(?:(?:${unit})|(?:${partialUnit})(?=$))`, "gu")
})()
const ARITHMETIC_PATTERN = (() => {
  const operand = `(?:${QUANTITY_PATTERN.source}|${SPOKEN_NUMBER})`
  const operator = "(?:不等于|加上|减去|乘以|除以|等于|大于|小于|加|减|乘|除|[+−×÷=<>])"
  // Retain unfinished operators at the live edge, e.g. "十七加二十五等".
  return new RegExp(`${operand}(?:[ \\t]*${operator}[ \\t]*(?:${operand})?)+(?:[ \\t]*(?:不等|不|等|大|小)(?=$))?`, "gu")
})()

/** Only the first segment is shortened; legacy keeps the previous 12/24-unit policy. */
export function speechSentences(text: string, complete: boolean, firstSegment = false, firstSegmentPolicy: FirstSpeechSegmentPolicy = "short"): {sentences: string[]; consumed: number} {
  const sentences: string[] = []
  const short = firstSegment && firstSegmentPolicy === "short"
  // Keep a leading list marker with its item; "1." alone must not consume the
  // short answer chunk. A decimal has no whitespace after its dot. Completed
  // numeric-only answers still flush unchanged below, including "42. ".
  const firstListMarkerEnd = short ? (/^\s*(?:\d+[.)](?=\s)|(?:\d+|[一二三四五六七八九十]+)、)\s*/u.exec(text)?.[0].length ?? 0) : 0
  // Bit 1 protects URL punctuation; bit 2 protects cuts within words/numbers/URLs.
  const protectedAt = new Uint8Array(text.length + 1)
  // Also retain unfinished numeric suffixes (1e, 1e-, -.) until another delta resolves them.
  for (const pattern of [/\b(?:https?:\/{0,2}|www\.)[^\s，。！？；、"'<>]*/giu,
    /[+-]?(?:\d+(?:[.,:/+\-=]\d+)*(?:\.(?=[eE]|$))?|\.(?:\d+|(?=$)))(?:[eE][+-]?(?:\d+|(?=$)))?(?:[%％]|[.,:/+\-=](?=$))?/gu,
    /[A-Za-z][A-Za-z0-9_'’-]*/gu]) {
    for (const match of text.matchAll(pattern)) {
      const begin = match.index!, end = begin + match[0].length
      const url = /^(?:https?:|www\.)/iu.test(match[0])
      for (let index = begin; index < end; index++) {
        if (url) protectedAt[index] |= 1
        if (index > begin) protectedAt[index] |= 2
      }
    }
  }
  if (short) {
    // A quantity is one spoken unit. Include incomplete unit prefixes at the
    // live edge, so e.g. "23公" cannot be committed before "斤" arrives.
    for (const pattern of [QUANTITY_PATTERN, SPOKEN_NUMBER_PATTERN, ARITHMETIC_PATTERN]) {
      for (const match of text.matchAll(pattern)) {
        for (let index = match.index! + 1; index < match.index! + match[0].length; index++) protectedAt[index] |= 2
      }
    }
  }
  const safeCut = (at: number) => !(protectedAt[at] & 2) &&
    !(/[\uD800-\uDBFF]/u.test(text[at - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(text[at] ?? "")) &&
    (!short || !(text[at - 1] === "\u200d" || text[at] === "\u200d" ||
      /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe00-\ufe0f\ufe20-\ufe2f]/u.test(text[at] ?? "") ||
      ((text.codePointAt(at) ?? 0) >= 0x1f3fb && (text.codePointAt(at) ?? 0) <= 0x1f3ff) ||
      ((text.codePointAt(at) ?? 0) >= 0x1f1e6 && (text.codePointAt(at) ?? 0) <= 0x1f1ff &&
        (text.codePointAt(at - 2) ?? 0) >= 0x1f1e6 && (text.codePointAt(at - 2) ?? 0) <= 0x1f1ff)))
  const append = (begin: number, end: number) => {
    while (begin < end) {
      let cut = Math.min(begin + 120, end)
      if (cut < end && !safeCut(cut)) {
        while (cut > begin && !safeCut(cut)) cut--
        // A single overlong token still needs bounded synthesis; never split a surrogate pair.
        if (cut === begin) {
          cut = Math.min(begin + 120, end)
          if (/[\uD800-\uDBFF]/u.test(text[cut - 1] ?? "")) cut--
        }
      }
      const value = text.slice(begin, cut)
      if (value.trim()) {sentences.push(value); firstSegment = false}
      begin = cut
    }
  }
  let start = 0
  let spoken = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (index >= firstListMarkerEnd && !/[\s，,、。！？!?；;：:“”「」『』()（）"']/u.test(char) && !/[\uDC00-\uDFFF]/u.test(char)) spoken++
    const lookahead = index + 1 < text.length
    const punctuation = index >= firstListMarkerEnd && !(protectedAt[index] & 1) && (/[。！？!?；;\n]/u.test(char) ||
      (char === "." && ((complete && !lookahead) || /\s/.test(text[index + 1] ?? ""))))
    const clause = firstSegment && (short ? spoken >= 4 && /[，,、：:]/u.test(char) : index + 1 - start >= 12 && /[，,、]/u.test(char)) &&
      !(protectedAt[index] & 1) && safeCut(index + 1) &&
      !(char === "," && /\d/u.test(text[index - 1] ?? "") && !lookahead && !complete)
    // Two code points of lookahead keep word/quantity/emoji boundaries causal:
    // a full answer and one-character deltas make the same first-cut decision.
    const tail = firstSegment && short ? text.slice(index + 1, index + 9) : ""
    const shortReady = complete || Array.from(tail.slice(0, 4)).length >= 2
    const natural = short && spoken >= 4 && (/[ \t]/u.test(char) || /^(?:但是|不过|所以|因此|然后|接着|并且|而且|因为|同时)/u.test(tail))
    const early = firstSegment && (short ? (spoken >= 8 || natural) && shortReady : index + 1 - start >= 24 && (complete || lookahead)) && safeCut(index + 1) &&
      !(short ? /[，,、。！？!?；;：:\n]/u : /[，,、。！？!?；;\n]/u).test(text[index + 1] ?? "")
    if (punctuation || clause || early) {
      append(start, index + 1)
      start = index + 1
      spoken = 0
    }
  }
  if (complete && start < text.length) {
    append(start, text.length)
    start = text.length
  }
  return {sentences, consumed: start}
}

/** Formal output is the only entrance. Persist before sound, and never resume interrupted audio. */
export class RuntimeVoicePlayback {
  private records = new Map<string, PlaybackRecord>()
  private buffers = new Map<string, OutputBuffer>()
  private queue: Sentence[] = []
  private current?: Sentence
  private streaming?: {key: string; token: string; epoch: number}
  private epoch = 0
  private draining = false
  private stopped = false
  private held = false
  constructor(private readonly deps: {
    store: VoicePlaybackStore; player: VoiceSentencePlayer
    priority(output: FormalOutput): number
    firstSegmentPolicy?: FirstSpeechSegmentPolicy
    /** Show a display-only output on the glasses (no sound). Absent hosts simply do not speak it. */
    display?: (output: FormalOutput) => void
    /** The glasses have no display and the user chose the phone: a silent phone notification. */
    notify?: (output: FormalOutput) => void
    now?: () => number
    /** Diagnostic JS clock only; never substitute wall time when unavailable. */
    monotonicNow?: () => number
    changed?: (record: PlaybackRecord) => void
    error?: (error: unknown) => void
    timing?: (value: VoicePlaybackTiming) => void
    /** Looked up when an output's first sentence starts playing, i.e. after routing has answered. */
    announce?: (target: AnnouncementTarget) => SpeechAnnouncement | null
  }) {
    const saved = deps.store.load()
    if (Array.isArray(saved)) for (const raw of saved.slice(-1000)) {
      if (raw && typeof raw === "object" && typeof raw.id === "string" && typeof raw.sessionId === "string" && typeof raw.outputId === "string" && Number.isSafeInteger(raw.sequence)) {
        this.records.set(raw.id, {...raw, state: terminal(raw.state) ? raw.state : "skipped"})
      }
    }
  }
  snapshot(): PlaybackRecord[] {return [...this.records.values()]}
  private observe(value: VoicePlaybackTiming) {
    try {this.deps.timing?.(value)} catch { /* Timing observers must not change speech delivery. */ }
  }
  private observePhase(buffer: OutputBuffer, phase: "first_text" | "first_segment_queued", characters?: number) {
    let monotonicMs: number | undefined
    try {
      const at = this.deps.monotonicNow ? this.deps.monotonicNow() : globalThis.performance?.now()
      if (typeof at === "number" && Number.isFinite(at) && at >= 0) monotonicMs = at
    } catch { /* Missing diagnostic clock must not affect playback. */ }
    this.observe({outputId: buffer.outputId, sessionId: buffer.sessionId, runId: buffer.runId, phase,
      timestampMs: (this.deps.now ?? Date.now)(), ...(monotonicMs === undefined ? {} : {monotonicMs}),
      ...(characters === undefined ? {} : {characters})})
  }
  private traceSentence(item: Sentence, token: string) {
    const buffer = this.buffers.get(item.key)
    if (!buffer) return
    const isAck = /^(?:我看一下|我看看|让我看一下|稍等|请稍等|正在处理|让我想想|let me (?:check|look)|one moment)[。.!！…\s]*$/i.test(item.text.trim())
    try {this.deps.player.trace?.({token, outputId: buffer.outputId, runId: buffer.runId,
      sessionId: buffer.sessionId, isAck})} catch { /* Diagnostics must never interrupt playback. */ }
  }
  private write(key: string, state: PlaybackState, output?: FormalOutput) {
    const previous = this.records.get(key)
    const record: PlaybackRecord = {id: key, sessionId: output?.session_id ?? previous!.sessionId,
      outputId: output?.output_id ?? previous!.outputId, sequence: output?.sequence ?? previous!.sequence,
      state, updatedAt: (this.deps.now ?? Date.now)()}
    this.records.delete(key); this.records.set(key, record)
    for (const id of this.records.keys()) {
      if (this.records.size <= 1000) break
      if (!this.buffers.has(id) && this.current?.key !== id) this.records.delete(id)
    }
    this.deps.store.save(this.snapshot())
    this.deps.changed?.(record)
  }
  /** accept() has already returned for anything finished or seen at this sequence, so what reaches here
   * was never played on this phone (or is the next piece of an output being played from a fresh replay). */
  private freshUnplayed(output: FormalOutput, _previous: PlaybackRecord | undefined): boolean {
    if (!output.occurred_at) return false
    const at = Date.parse(output.occurred_at)
    const now = (this.deps.now ?? Date.now)()
    return Number.isFinite(at) && now - at >= -FRESH_REPLAY_SKEW_MS && now - at <= FRESH_REPLAY_MS
  }
  accept(output: FormalOutput) {
    const key = keyFor(output), previous = this.records.get(key)
    if (this.stopped || (previous && (terminal(previous.state) || output.sequence <= previous.sequence))) return
    // Replayed output is history and is not spoken again, except an output the Runtime produced moments
    // before this phone first attached to a new session (Issues #6: a guardian or the background speaks in a
    // session the phone joins late). No record means it was never played here; old output stays skipped.
    if (output.replayed && !this.freshUnplayed(output, previous)) {
      this.drop(key)
      this.write(key, "skipped", output)
      return
    }
    if (output.phase === "cancelled" || output.phase === "failed") {
      this.drop(key); this.write(key, output.phase === "cancelled" ? "interrupted" : "failed", output); return
    }
    // The interrupt gate already decided: display_only outputs are shown, never spoken. Deltas wait for the authoritative text.
    if (output.interrupt?.outcome === "display_only") {
      this.drop(key)
      if (output.phase !== "completed") return
      try {
        if (output.interrupt.fallback === "phone_notification") this.deps.notify?.(output)
        else this.deps.display?.(output)
      } catch (error) {this.deps.error?.(error)}
      this.write(key, "displayed", output)
      return
    }
    const priority = this.deps.priority(output)
    if (priority <= 0 || output.delivery_kind === "unknown") {this.write(key, "skipped", output); return}
    let buffer = this.buffers.get(key)
    if (!buffer) {
      buffer = {text: "", consumed: 0, complete: false, priority, firstChunkQueued: false, firstTextObserved: false,
        runId: output.run_id, sessionId: output.session_id, activityId: output.activity_id ?? null, outputId: output.output_id}
      this.buffers.set(key, buffer)
    }
    if (!buffer.firstTextObserved && (output.phase === "delta" || output.phase === "completed") && output.text.trim()) {
      buffer.firstTextObserved = true
      this.observePhase(buffer, "first_text")
    }
    if (output.phase === "delta") {
      buffer.text += output.text
    } else if (output.phase === "completed") {
      // Complete is authoritative; if the previously spoken prefix changed, do not repeat it.
      if (buffer.consumed && !output.text.startsWith(buffer.text.slice(0, buffer.consumed))) {
        this.drop(key); this.write(key, "skipped", output); return
      }
      buffer.text = output.text; buffer.complete = true
    }
    if (buffer.text.length > 32_000) {this.drop(key); this.write(key, "failed", output); return}
    const split = speechSentences(buffer.text.slice(buffer.consumed), buffer.complete, !buffer.firstChunkQueued, this.deps.firstSegmentPolicy)
    // An empty terminal output needs no queue slot and must not displace pending speech.
    if (buffer.complete && !split.sentences.length && !this.queue.some(item => item.key === key) && this.current?.key !== key) {
      this.buffers.delete(key); this.write(key, "completed", output)
      void this.drain()
      return
    }
    this.write(key, "streaming", output)
    // Keep text in Runtime, but fail local speech explicitly if its finite queue cannot accept it.
    const rejectOverflow = () => {
      this.drop(key); this.write(key, "failed", output)
      this.deps.error?.(new Error("语音队列已满，请在会话中查看完整回复。"))
    }
    if (split.sentences.length > MAX_QUEUED_SENTENCES) {rejectOverflow(); return}
    while (this.buffers.size > MAX_PENDING_OUTPUTS || this.queue.length + split.sentences.length > MAX_QUEUED_SENTENCES) {
      const victim = [...this.buffers.entries()].filter(([id, value]) => id !== key && value.priority < priority)
        .sort((a, b) => a[1].priority - b[1].priority)[0]?.[0]
      if (!victim) {rejectOverflow(); return}
      this.drop(victim); this.write(victim, "interrupted")
    }
    const firstSegmentQueued = split.sentences.length > 0 && !buffer.firstChunkQueued
    if (split.sentences.length) buffer.firstChunkQueued = true
    buffer.consumed += split.consumed
    split.sentences.forEach((text, index) => this.queue.push({key, text, priority, ...(firstSegmentQueued && index === 0 ? {first: true} : {})}))
    if (firstSegmentQueued) this.observePhase(buffer, "first_segment_queued", Array.from(split.sentences[0]!).length)
    if (split.sentences.length) {
      this.write(key, "queued")
      if (this.current && this.current.priority < priority) {
        const interrupted = this.current.key
        this.drop(interrupted); this.write(interrupted, "interrupted")
      }
    }
    void this.drain()
  }
  private drop(key: string) {
    this.queue = this.queue.filter(item => item.key !== key)
    this.buffers.delete(key)
    if (this.current?.key === key) {this.epoch++; this.deps.player.cancel(); this.current = undefined; this.streaming = undefined}
  }
  /** Holding during user speech prevents a late model output from talking over the question. */
  hold(value: boolean) {this.held = value; if (!value) void this.drain()}
  interrupt() {
    this.epoch++; this.deps.player.cancel()
    const keys = new Set([...this.queue.map(item => item.key), ...this.buffers.keys(), ...(this.current ? [this.current.key] : [])])
    this.queue = []; this.current = undefined; this.streaming = undefined; this.buffers.clear()
    for (const key of keys) if (this.records.has(key)) this.write(key, "interrupted")
  }
  stop() {this.stopped = true; this.interrupt()}
  private announcement(item: Sentence): SpeechAnnouncement | null {
    const buffer = item.first ? this.buffers.get(item.key) : undefined
    if (!buffer || !this.deps.announce) return null
    try {
      return this.deps.announce({sessionId: buffer.sessionId, activityId: buffer.activityId, outputId: buffer.outputId})
    } catch {return null}
  }
  /**
   * The text to speak: the content only, never the speaker's name (Kevin 10-07: no 「可乐：」 or
   * Experience name before replies). The announcement is still taken so its cue stays matched to
   * this answer; the cue never plays here (waiting for it would delay the first sentence), it plays
   * through cue() while the answer is still being produced.
   */
  private announced(item: Sentence): {text: string} {
    this.announcement(item)
    return {text: item.text}
  }
  /**
   * Who is about to answer (§6), played only while nothing is speaking or queued. The first
   * sentence's own prepare() cancels a cue still playing, so it never holds speech back.
   */
  cue(kind: string) {
    const earcon = this.deps.player.earcon
    if (!earcon || this.stopped || this.held || this.current || this.streaming || this.queue.length) return
    const token = `d21_cue_${(this.deps.now ?? Date.now)().toString(36)}_${this.epoch}_${Math.random().toString(36).slice(2)}`
    try {this.deps.player.prepare(token)} catch (error) {this.deps.error?.(error); return}
    void earcon(kind, token).catch(error => this.deps.error?.(error))
  }
  private async drain() {
    if (this.draining || this.stopped || this.held) return
    if (this.deps.player.stream) return this.drainStreaming()
    this.draining = true
    try {
      while (this.queue.length && !this.stopped && !this.held) {
        this.queue.sort((a, b) => b.priority - a.priority)
        const item = this.queue.shift()!
        this.current = item
        const epoch = this.epoch
        const token = `d21_${(this.deps.now ?? Date.now)().toString(36)}_${epoch}_${Math.random().toString(36).slice(2)}`
        this.write(item.key, "playing")
        try {
          this.deps.player.prepare(token)
          const {text} = this.announced(item)
          this.traceSentence(item, token)
          const result = await this.deps.player.speak(text, token)
          if (epoch !== this.epoch) continue
          if (result.state !== "completed") {this.drop(item.key); this.write(item.key, "interrupted"); continue}
          this.observe({outputId: this.records.get(item.key)!.outputId, ttsMs: result.ttsMs, durationMs: result.durationMs})
          if (this.buffers.get(item.key)?.complete && !this.queue.some(next => next.key === item.key)) {
            this.write(item.key, "completed"); this.buffers.delete(item.key)
          }
        } catch (error) {
          if (epoch === this.epoch) {this.drop(item.key); this.write(item.key, "failed"); this.deps.error?.(error)}
        } finally {
          if (this.current === item) this.current = undefined
        }
      }
    } finally {
      this.draining = false
      if (this.queue.length && !this.stopped && !this.held) void this.drain()
    }
  }
  private streamingWorkPending() {
    if (!this.streaming) return this.queue.length > 0
    return this.buffers.get(this.streaming.key)?.complete === true || this.queue.some(item =>
      item.key === this.streaming!.key || item.priority >= (this.current?.priority ?? 0))
  }
  private async drainStreaming() {
    const player = this.deps.player.stream!
    this.draining = true
    try {
      while (!this.stopped && !this.held) {
        this.queue.sort((a, b) => b.priority - a.priority)
        let stream = this.streaming
        if (stream) {
          const same = this.queue.findIndex(item => item.key === stream!.key)
          const buffer = this.buffers.get(stream.key)
          if (same < 0) {
            const next = this.queue[0]
            // Keep ownership while awaiting later deltas. An equal-priority
            // output may follow after a real drain; lower priorities wait.
            if (!buffer?.complete && !(next && next.priority === this.current?.priority)) break
            const owner = stream
            try {
              const result = await player.finish(owner.token)
              if (this.streaming !== owner || owner.epoch !== this.epoch) continue
              if (result.state !== "completed") {
                this.drop(owner.key); this.write(owner.key, "interrupted"); continue
              }
              this.streaming = undefined; this.current = undefined
              this.observe({outputId: this.records.get(owner.key)!.outputId, durationMs: result.durationMs})
              if (this.buffers.get(owner.key)?.complete && !this.queue.some(item => item.key === owner.key)) {
                this.buffers.delete(owner.key); this.write(owner.key, "completed")
              } else this.write(owner.key, "streaming")
            } catch (error) {
              if (this.streaming === owner && owner.epoch === this.epoch) {
                this.drop(owner.key); this.write(owner.key, "failed"); this.deps.error?.(error)
              }
            }
            continue
          }
          // A lower-priority output cannot interleave its PCM into this track.
          const [item] = this.queue.splice(same, 1)
          this.current = item
        } else {
          const item = this.queue.shift()
          if (!item) break
          this.current = item
          stream = {key: item.key, token: `d21_${(this.deps.now ?? Date.now)().toString(36)}_${this.epoch}_${Math.random().toString(36).slice(2)}`, epoch: this.epoch}
          this.streaming = stream
          try {this.deps.player.prepare(stream.token)} catch (error) {
            this.drop(stream.key); this.write(stream.key, "failed"); this.deps.error?.(error); continue
          }
        }
        const owner = stream
        this.write(owner.key, "playing")
        try {
          const {text} = this.announced(this.current!)
          this.traceSentence(this.current!, owner.token)
          const result = await player.append(text, owner.token)
          if (this.streaming !== owner || owner.epoch !== this.epoch) continue
          if (result.state !== "queued") {
            this.drop(owner.key); this.write(owner.key, "interrupted"); continue
          }
          this.observe({outputId: this.records.get(owner.key)!.outputId, ttsMs: result.ttsMs})
        } catch (error) {
          if (this.streaming === owner && owner.epoch === this.epoch) {
            this.drop(owner.key); this.write(owner.key, "failed"); this.deps.error?.(error)
          }
        }
      }
    } finally {
      this.draining = false
      if (!this.stopped && !this.held && this.streamingWorkPending()) void this.drain()
    }
  }
}
