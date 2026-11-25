import type {Kv} from "../code/types"

export type TaskScope = {source: string; userId: string; pauseEpoch: number}
type Grant = TaskScope & {digest: string}
const KEY = "aios.explicit-experience-grants.v1"
const sameScope = (a: TaskScope, b: TaskScope) => a.source === b.source && a.userId === b.userId && a.pauseEpoch === b.pauseEpoch
/** Small synchronous authorization record, never a saved run or queued output. */
export class ExplicitTaskGrants {
  constructor(private readonly kv: Kv) {}
  private read(): Record<string, Grant> {
    const value = this.kv.get<Record<string, Grant>>(KEY)
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  }
  allows(owner: string, digest: string, scope: TaskScope | null): boolean {
    const grant = this.read()[owner]
    return !!scope && !!grant && sameScope(grant, scope) && grant.digest === digest
  }
  grant(owner: string, digest: string, scope: TaskScope) {
    this.kv.set(KEY, {...this.read(), [owner]: {...scope, digest}})
  }
  revoke(owner: string) {
    const grants = this.read()
    if (!Object.prototype.hasOwnProperty.call(grants, owner)) return
    delete grants[owner]
    this.kv.set(KEY, grants)
  }
  /** A successful authoritative library refresh invalidates disabled/changed installs. */
  reconcile(installs: Map<string, string>, scope: TaskScope | null) {
    const grants = this.read()
    let changed = false
    for (const [owner, grant] of Object.entries(grants)) {
      if (!scope || !grant || !sameScope(grant, scope) || installs.get(owner) !== grant.digest) {
        delete grants[owner]
        changed = true
      }
    }
    if (changed) this.kv.set(KEY, grants)
  }
}
