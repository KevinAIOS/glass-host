import type {DataProvider} from "../../../aios/packages/glass-contract/src/app-data"
import {HttpDataProvider} from "./data-provider"
import type {ConnectorCredentials} from "./runtime-workbench"
/** D21 requires a server grant and revocation path; an optional local-only provider is insufficient. */
export type AuthorizedDataProvider = DataProvider & Required<Pick<DataProvider, "grant" | "revoke" | "cancel">>
export function createAuthorizedDataProvider(
  credentials: Pick<ConnectorCredentials, "baseUrl" | "token">,
): AuthorizedDataProvider {
  return new HttpDataProvider(credentials.baseUrl, credentials.token)
}
