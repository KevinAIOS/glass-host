import {X3Error} from "../../../../aios/adapters/x3/wire"

/** Explicit launch only. The caller waits for consent, then existing permission
 * and capability refresh; no capture, model request or background retry starts.
 * Session checks prevent a late dialog result from authorizing another device. */
export async function ensureX3DevicePermission(ports: {
  current(): boolean
  granted(): Promise<boolean>
  confirm(): Promise<boolean>
  grant(): Promise<boolean>
  refresh(): Promise<void>
}, capability: "camera" | "display") {
  const check = () => {if (!ports.current()) throw new X3Error("device_changed")}
  check()
  const granted = await ports.granted()
  check()
  if (!granted) {
    const consent = await ports.confirm()
    check()
    if (!consent) throw new X3Error(`${capability}_permission_denied`)
    const allowed = await ports.grant()
    check()
    if (!allowed) throw new X3Error(`${capability}_permission_denied`)
  }
  await ports.refresh()
  check()
}

export const ensureX3DisplayPermission = (ports: Parameters<typeof ensureX3DevicePermission>[0]) =>
  ensureX3DevicePermission(ports, "display")
