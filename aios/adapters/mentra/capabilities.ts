import type {Capabilities} from "../../../mobile/modules/engine/src/types/hardware"
import {createCapabilityCatalog, type Capability, type CapabilityId} from "../../packages/glass-contract/src/index.js"

/** Translate source declarations only. No device availability or hardware validation is inferred. */
export function mapCapabilityDeclarations(profile: Capabilities): Capability[] {
  const declared: Partial<Record<CapabilityId, boolean | undefined>> = {
    "aios.input": profile.hasButton,
    "aios.display": profile.hasDisplay,
    "aios.microphone": profile.hasMicrophone,
    "aios.speaker": profile.hasSpeaker,
    "aios.photo": profile.hasCamera,
    "aios.video": profile.hasCamera === false ? false : profile.camera?.video?.canRecord,
    "aios.stream": profile.hasCamera === false ? false : profile.camera?.video?.canStream,
    "aios.wifi": profile.hasWifi,
    "aios.led": profile.hasLight,
    "aios.ota": profile.hasOta,
    "aios.imu": profile.hasIMU,
  }
  return createCapabilityCatalog().map((capability) => ({
    ...capability,
    declaration:
      declared[capability.id] === true ? "supported" : declared[capability.id] === false ? "unsupported" : "unknown",
  }))
}
