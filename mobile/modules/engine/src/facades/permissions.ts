import appRegistry from "../services/AppRegistry"
import type {AppletPermission} from "../types"
import {permissions as osPermissions} from "./osPermissions"
export * from "./osPermissions"
export const permissions = {
  ...osPermissions,
  async requirementsForMiniapp(packageName: string): Promise<AppletPermission[]> {
    const apps = await appRegistry.getInstalledMiniapps()
    return apps.find((a) => a.packageName === packageName)?.permissions ?? []
  },
}
