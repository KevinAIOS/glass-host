import type {AppDataBroker} from "./data-broker"
import type {DataProvider} from "../../../aios/packages/glass-contract/src/app-data"
const sessions = new Map<AppDataBroker, string>()
let provider: DataProvider | undefined
export const appDataSessions = {
  attach(app: string, broker: AppDataBroker) {
    sessions.set(broker, app)
    return () => {
      broker.close()
      sessions.delete(broker)
    }
  },
  revoke(app?: string) {
    for (const [b, name] of sessions) if (!app || name === app) b.revoke()
  },
  configure(next?: DataProvider) {
    this.revoke()
    provider = next
  },
  provider() {
    return provider
  },
}
