/**
 * Echo filter for the glasses voice chain. The glasses microphone hears the glasses speaker, so
 * while the assistant talks (and just after) ASR can turn the assistant's own words into a "user"
 * utterance (10-07: 「我先继续盯着…」 → user 「救主我先继续盯着」 → a new answer → … every ~5 s).
 * Such an utterance is dropped: never routed, never sent to the Hub. Speech that differs from what
 * the assistant just said (a real barge-in) always goes through. Pure text comparison, no model.
 */

/** How long after the assistant's speech ends an utterance can still be its echo. */
export const ECHO_TAIL_MS = 800
/** Spoken sentences older than this (after speech ended) are no longer compared. */
export const ECHO_RECENT_MS = 10_000
/** Similarity at or above which an utterance in the window counts as echo. */
export const ECHO_SIMILARITY = 0.6
/** An utterance this short (normalized chars) that appears verbatim in recent speech is echo. */
export const ECHO_SHORT_MAX_CHARS = 4
/** A partial needs this many chars before it can decide a barge-in during playback. */
export const ECHO_PARTIAL_DECIDE_CHARS = 6

/** Letters and digits only, lower-cased: punctuation and spaces never count. */
export const normalizeEchoText = (text: string) => Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))

const bigrams = (chars: string[]) => {
  const out: string[] = []
  for (let index = 0; index + 1 < chars.length; index++) out.push(chars[index]! + chars[index + 1]!)
  return out
}

/**
 * How much of the utterance is found in the recent assistant text, 0..1. The mean of bigram
 * containment (order) and character containment (tolerates a one-character ASR substitution such as
 * 「我先接着盯着」 for 「我先继续盯着」). Measured as a share of the utterance, not of the speech,
 * so a short echo of a long answer still scores high.
 */
export function echoSimilarity(utterance: string, recent: string): number {
  const said = normalizeEchoText(utterance)
  const heard = normalizeEchoText(recent)
  if (!said.length || !heard.length) return 0
  const heardText = heard.join("")
  const saidText = said.join("")
  if (said.length <= ECHO_SHORT_MAX_CHARS && heardText.includes(saidText)) return 1
  if (said.length < 2) return 0
  const heardBigrams = new Set(bigrams(heard))
  const saidBigrams = bigrams(said)
  const bigramShare = saidBigrams.filter(value => heardBigrams.has(value)).length / saidBigrams.length
  const heardChars = new Set(heard)
  const charShare = said.filter(value => heardChars.has(value)).length / said.length
  return (bigramShare + charShare) / 2
}

export type EchoVerdict = {echo: boolean; similarity: number; inWindow: boolean}

/** Tracks what the assistant has spoken and when; decides whether an utterance is its echo. */
export class EchoTracker {
  private sentences: Array<{text: string; endedAt: number | null}> = []
  private speaking = false
  private lastEndedAt = Number.NEGATIVE_INFINITY
  constructor(private readonly now: () => number = Date.now) {}

  /** A sentence is being played (or queued into the playing track). */
  spoke(text: string) {
    this.prune()
    this.speaking = true
    if (text.trim()) this.sentences.push({text, endedAt: null})
  }
  /** Playback finished, failed or was cancelled. */
  ended() {
    if (!this.speaking) return
    const at = this.now()
    this.speaking = false; this.lastEndedAt = at
    for (const sentence of this.sentences) if (sentence.endedAt === null) sentence.endedAt = at
  }
  reset() {this.sentences = []; this.speaking = false; this.lastEndedAt = Number.NEGATIVE_INFINITY}

  /** During playback or within ECHO_TAIL_MS after it. */
  inWindow(at = this.now()) {return this.speaking || at - this.lastEndedAt <= ECHO_TAIL_MS}

  recentText(at = this.now()) {
    this.prune(at)
    return this.sentences.map(sentence => sentence.text).join("\n")
  }

  /** `startedInWindow`: the utterance began while the window was open (its final may arrive later). */
  judge(text: string, startedInWindow = false, at = this.now()): EchoVerdict {
    const inWindow = startedInWindow || this.inWindow(at)
    if (!inWindow) return {echo: false, similarity: 0, inWindow}
    const similarity = echoSimilarity(text, this.recentText(at))
    return {echo: similarity >= ECHO_SIMILARITY, similarity: Math.round(similarity * 100) / 100, inWindow}
  }

  private prune(at = this.now()) {
    this.sentences = this.sentences.filter(sentence => sentence.endedAt === null || at - sentence.endedAt <= ECHO_RECENT_MS)
  }
}
