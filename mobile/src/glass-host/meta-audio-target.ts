import type {MetaSnapshot} from "./meta-native"

export type RememberedGlasses = {id: string; name: string}

/**
 * Bluetooth name the native glasses audio route must match.
 *
 * DAT reports the device's real name only while its own link is connected; when that link
 * drops (glasses doffed, DAT session lost) the selected device disappears or falls back to a
 * placeholder name, although the glasses' HFP microphone is still there. Passing null then
 * left native capture with no target and it never started again (seen 05:12–05:26: every
 * retry failed "target=null" until the app restarted). Keep the name last confirmed for the
 * same selected device instead.
 */
export function glassesAudioTarget(state: Pick<MetaSnapshot, "selected" | "devices">, selectedId: string | null,
  remembered: RememberedGlasses | null): {name: string | null; remember: RememberedGlasses | null} {
  const id = state.selected ?? selectedId
  const device = state.devices.find((d) => d.id === id)
  if (device?.available && device.name) return {name: device.name, remember: {id: device.id, name: device.name}}
  if (id && remembered?.id === id) return {name: remembered.name, remember: null}
  return {name: device?.name ?? null, remember: null}
}
