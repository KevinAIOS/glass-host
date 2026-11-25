import type {ImageSourcePropType} from "react-native"

/**
 * 「助手音色」 rows show only the provider: its name and its mark.
 *
 * Public candidate: the third-party provider icons (豆包 / 通义千问 / 智谱) and the unverified
 * avatar were cleared, as the 10-07 note required before public launch (changes/TREATMENTS.md).
 * Every row uses the existing fallback: a neutral colored badge with its name.
 */
export type ProviderMark = {name: string; badge: string; color: string; logo?: ImageSourcePropType}

export const PROVIDER_MARKS: Record<string, ProviderMark> = {
  kola: {name: "可乐", badge: "可乐", color: "#9E4A2B"},
  doubao: {name: "豆包", badge: "豆包", color: "#3B6FE0"},
  qwen: {name: "通义千问", badge: "千问", color: "#615CED"},
  zhipu: {name: "智谱", badge: "智谱", color: "#2D5BD6"},
}

/** The mark for a package the app does not know yet: its own name on a grey badge. */
export const providerMark = (packageId: string, displayName: string): ProviderMark =>
  PROVIDER_MARKS[packageId] ?? {name: displayName.replace(/（.*?）/g, ""), badge: displayName.slice(0, 2), color: "#5A5A5F"}
