import type {AddressingNames} from "./runtime-workbench"

/**
 * Phone side of conversation routing (design 对话路由 §3, §7, §8). The Hub owns
 * every routing decision; the phone only wakes on names, hands each utterance
 * over and stops its own speech at once on an interrupt word.
 */

/** Hub keep-alive (§4). Unwoken speech is transcribed this long after a reply so the Hub can judge it. */
export const ROUTED_FOLLOWUP_MS = 60_000
/** The phone's previous unwoken follow-up window, kept for Hubs without routing. */
export const LEGACY_FOLLOWUP_MS = 20_000
/** How often the names list is re-read; only a new version reconfigures the wake engine. */
export const NAMES_REFRESH_MS = 2 * 60 * 1000

const INTERRUPT = /^(?:好了|行了|可以了)?(?:停|停下|停止|停一下|停停|别说了|不要说了|别讲了|闭嘴|安静)(?:吧|啊|呀|了)?$/u

/** Rule 1 words. The Hub still receives the utterance; the phone only stops talking immediately. */
export function isInterruptPhrase(text: string): boolean {
  const compact = text.replace(/[\s\p{P}\p{S}]/gu, "")
  return compact.length > 0 && compact.length <= 8 && INTERRUPT.test(compact)
}

/** Every name and alias the wake engine should hear, mapped to the canonical name sent as wake_name. */
export function wakeKeywords(names: AddressingNames): Map<string, string> {
  const keywords = new Map<string, string>()
  for (const entry of names.names) {
    for (const keyword of [entry.name, ...entry.aliases]) {
      const value = keyword.trim()
      if (value && !keywords.has(value)) keywords.set(value, entry.name)
    }
  }
  return keywords
}

/** How long a wake word said on its own keeps the next sentence addressed to the assistant. */
export const WAKE_CARRY_MS = 8_000
/**
 * The wake word said on its own (「你好可乐」 and a pause): nothing left once the wake word, its common
 * ASR variants and punctuation are removed. The next sentence then belongs to the assistant.
 */
export function isWakeOnly(text: string): boolean {
  const body = text.replace(/[\s\p{P}\p{S}]/gu, "").replace(/^(你好|嗨|嘿)?(可乐|可了|可能|可勒|克勒|可拉|可莱)/u, "")
  return body.length === 0
}

