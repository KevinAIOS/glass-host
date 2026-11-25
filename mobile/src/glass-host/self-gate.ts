/**
 * Own voice by loudness only (design 对话路由 11.7, no voiceprint yet): the glasses' call microphone sits
 * at the wearer's mouth and favours it; the wearer speaks around -20 dBFS there, a bystander far below.
 */
export const OWN_VOICE_DBFS = -45
export const pSelfOf = (dbfs: unknown): number | null =>
  typeof dbfs === "number" && Number.isFinite(dbfs) ? (dbfs >= OWN_VOICE_DBFS ? 0.9 : 0.2) : null
/**
 * The p_self sent to the Hub. Loudness only tells the wearer apart on the glasses' call microphone; on the
 * phone's own microphone it is unknown (null), never "not the wearer". With the developer test switch
 * (测试模式：不按音量判断是不是本人) on, every utterance is the wearer's own.
 */
export const ownVoiceOf = (route: unknown, dbfs: unknown, bypass: boolean): number | null =>
  bypass ? 0.9 : route === "glasses_sco" ? pSelfOf(dbfs) : null
