/**
 * 固件更新: what the Hub firmware page shows for the connected glasses.
 *
 * Meta glasses: display-only. The firmware is owned by Meta AI (see
 * aios/adapters/meta/firmware-policy.ts — `updateOwner: "meta_companion"`,
 * `installSupported: false`), so the page shows the version the adapter
 * reports and points to Meta AI. Other glasses: the legacy OTA flow
 * (mobile/src/glass-host/OtaPanel.tsx) does the real check / download / install.
 *
 * No react-native import: the mapping is testable under bun.
 */
import type {FirmwareAssessment, FirmwareInspection} from "../../../../aios/adapters/meta/firmware-policy"

export const META_PROFILE = "aios.device.meta-rayban"
export type FirmwareMode = "none" | "meta" | "managed"
/** Which page to show: nothing without glasses, display-only for Meta, the OTA flow otherwise. */
export function firmwareMode(profile: string | undefined, hasDevice: boolean): FirmwareMode {
  if (!hasDevice) return "none"
  return profile === META_PROFILE ? "meta" : "managed"
}

export const META_FIRMWARE_HINT = "这副眼镜的固件由 Meta AI 更新，AIOS 不提供安装或降级。要更新，打开 Meta AI，在眼镜设置里检查。"

export const compatibilityLabel: Record<FirmwareAssessment["reason"], string> = {
  sdk_compatible: "与 AIOS 兼容",
  firmware_unknown: "眼镜没报固件版本",
  device_update_required: "眼镜需要更新，拍照已停用",
  sdk_update_required: "AIOS 的眼镜适配需要更新，拍照已停用",
  compatibility_unknown: "兼容状态未知，拍照已停用",
  sdk_unvalidated: "这个 SDK 版本还没验证过，拍照已停用",
}

export type MetaFirmwareView = {
  name: string
  /** 现在是 1.2.3 / 眼镜没报版本 */
  version: string
  sdk: string
  compatibility: string
  /** Rejected assessments read as a warning. */
  warn: boolean
  /** Extra lines: offline / changed since first record. */
  notes: string[]
  hint: string
}
export function metaFirmwareView(i: FirmwareInspection): MetaFirmwareView {
  const notes: string[] = []
  if (!i.available) notes.push("眼镜现在没连上，显示的是上次记住的版本。")
  if (i.changed && i.baseline) notes.push(`固件从 ${i.baseline.firmware} 变成了 ${i.firmware || "未知"}，连接、拍照和录音要重新检查一遍。`)
  return {
    name: i.name,
    version: i.firmware.trim() ? `现在是 ${i.firmware.trim()}` : "眼镜没报版本",
    sdk: i.sdkVersion,
    compatibility: compatibilityLabel[i.assessment.reason],
    warn: !i.assessment.canCapture,
    notes,
    hint: META_FIRMWARE_HINT,
  }
}
