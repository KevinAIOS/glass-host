/** Product service isolation applies before dispatch, including URLs sent to glasses. */
import {BLOCKED_SERVICE_DOMAINS, isBlockedServiceHost} from "../packages/glass-contract/src/network-policy"
export {BLOCKED_SERVICE_DOMAINS, isBlockedServiceHost}
export function isAllowedEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase().replace(/\.$/, "")
    return (
      ["http:", "https:", "rtmp:", "rtmps:", "srt:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !isBlockedServiceHost(host)
    )
  } catch {
    return false
  }
}
/** An impossible SHA-256 pin rejects TLS to excluded services. HTTP is also disabled. */
export function androidNetworkSecurityConfig(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true"><trust-anchors><certificates src="system" /></trust-anchors></base-config>
  <domain-config cleartextTrafficPermitted="false">
${BLOCKED_SERVICE_DOMAINS.map((d) => `    <domain includeSubdomains="true">${d}</domain>`).join("\n")}
    <pin-set><pin digest="SHA-256">AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=</pin></pin-set>
  </domain-config>
</network-security-config>
`
}
