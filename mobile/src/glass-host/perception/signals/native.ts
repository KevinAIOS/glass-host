import {requireOptionalNativeModule} from "expo-modules-core"
import {observePhoneState, type PhoneState, type PhoneStateModule} from "./phone-state"

/** Existing APKs and non-Android Hosts report unsupported until this native module is present. */
export function onPhoneState(listener: (state: PhoneState) => void): () => void {
  return observePhoneState(requireOptionalNativeModule<PhoneStateModule>("AIOSPhoneSignals"), listener)
}
