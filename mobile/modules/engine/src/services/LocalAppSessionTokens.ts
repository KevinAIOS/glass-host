import type {MiniappAuthToken} from "../runtime/config"

/** Opaque capabilities accepted only by this Host, for one app incarnation.
 * Tokens are never persisted or sent to an upstream identity service. */
export class LocalAppSessionTokens {
  private readonly entries = new Map<string, {session: object; auth: MiniappAuthToken}>()
  constructor(
    private readonly random: () => string,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 5 * 60_000,
  ) {}

  issue(packageName: string, session: object, userId: string): MiniappAuthToken {
    if (!packageName || !userId) throw new Error("Local session identity is missing")
    const auth: MiniappAuthToken = {
      mentraUserId: userId,
      userId,
      packageName,
      issuer: "aios-local-host",
      token: `aios-session-${this.random()}`,
      expiresAt: this.now() + this.ttlMs,
    }
    this.entries.set(packageName, {session, auth})
    return {...auth}
  }

  validate(token: string, packageName: string, session: object): boolean {
    const entry = this.entries.get(packageName)
    return !!entry && entry.session === session && entry.auth.token === token && entry.auth.expiresAt > this.now()
  }

  get size(): number {
    return this.entries.size
  }

  revoke(packageName: string): void {
    this.entries.delete(packageName)
  }
}
