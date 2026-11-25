/** Process-local admission gate; native storage is the durable authority.
 * Fail closed until the host reads it. No network or timer on the input path.
 */
export type AiosRunState = {paused: boolean; generation: number; phase: string; hasPaused?: boolean; pauseEpoch?: number}
let state: AiosRunState = {paused: true, generation: -1, phase: "initializing"}
const listeners = new Set<() => void>()
export const isAiosPaused = () => state.paused
export const getAiosRunState = () => state
export function subscribeAiosRunState(listener: () => void) {
  listeners.add(listener)
  return () => {listeners.delete(listener)}
}
export function acceptAiosRunState(next: AiosRunState) {
  if (next.generation < state.generation) return
  if (next.generation === state.generation && next.paused === state.paused && next.phase === state.phase) return
  state = {...next}
  for (const listener of listeners) listener()
}

/** Cancel in-flight work at the pause edge, and reject old replies after resume. */
export async function withAiosAdmission<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (state.paused) throw new Error("AIOS 已暂停，请先恢复 AIOS。")
  const generation = state.generation
  const abort = new AbortController()
  const cancel = () => abort.abort()
  const remove = subscribeAiosRunState(() => {if (state.paused || state.generation !== generation) cancel()})
  signal?.addEventListener("abort", cancel, {once: true})
  if (signal?.aborted) cancel()
  try {
    const result = await work(abort.signal)
    if (abort.signal.aborted || state.paused || state.generation !== generation) throw new Error("AIOS 请求已取消。")
    return result
  } finally {remove(); signal?.removeEventListener("abort", cancel)}
}
