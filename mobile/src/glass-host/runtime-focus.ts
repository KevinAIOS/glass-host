/** Phone focus is independent from running Activities and MiniApp navigation. */
export const FOCUS_IDLE_MS = 3 * 60 * 1000
export type SessionFocus = {sessionId: string; touchedAt: number} | null
export type UtteranceLock = Readonly<{id: string; sessionId: string; activityId: string | null; createdAt: number}>
export function focusExpired(focus: SessionFocus, now: number): boolean {
  return !focus || now - focus.touchedAt >= FOCUS_IDLE_MS
}
export class SessionTurns {
  private queues = new Map<string, Promise<unknown>>()
  run<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const before = this.queues.get(sessionId) ?? Promise.resolve()
    const result = before.catch(() => undefined).then(operation)
    this.queues.set(sessionId, result)
    void result
      .finally(() => {
        if (this.queues.get(sessionId) === result) this.queues.delete(sessionId)
      })
      .catch(() => undefined)
    return result
  }
}
