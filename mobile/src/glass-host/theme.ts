// Shared role tokens for the native Host. System fonts remain platform-owned.
export const light = {
  surface: "#f2f2f7",
  panel: "#ffffff",
  ink: "#1c1c1e",
  muted: "#63636c",
  line: "#e5e5eb",
  primary: "#0066cc",
  onPrimary: "#ffffff",
  soft: "#e9f2ff",
  error: "#c53430",
  success: "#237948",
}
export const dark = {
  surface: "#000000",
  panel: "#1c1c1e",
  ink: "#f5f5f7",
  muted: "#a4a4ad",
  line: "#36363a",
  primary: "#70afff",
  onPrimary: "#001a35",
  soft: "#15283e",
  error: "#ff8b85",
  success: "#63ce91",
}
export const type = {
  title: {fontSize: 32, lineHeight: 41, fontWeight: "700"},
  heading: {fontSize: 22, lineHeight: 30, fontWeight: "600"},
  body: {fontSize: 16, lineHeight: 24, fontWeight: "400"},
  caption: {fontSize: 13, lineHeight: 19, fontWeight: "400"},
} as const
export const corners = {input: 12, button: 15, group: 16, action: 18} as const

/**
 * AIOS Hub design tokens. Every value comes from the delivery doc
 * (设计/AIOS-Hub-交付文档.html) and its generator (4-生成脚本/ui.py);
 * do not add new values here without a design change. Light only: the design
 * has no dark mode yet.
 */
export const hub = {
  color: {
    bg: "#F4F3F0",
    card: "#FFFFFF",
    ink: "#0A0A0B",
    sec: "#5A5A5F",
    weak: "#96959A",
    fill: "#E6E5E1",
    fill2: "#EDECE8",
    accent: "#9E4A2B",
    red: "#B3261E",
    devInk: "#3F5F8A",
    devBg: "#E6ECF3",
    chevron: "#C8C7C2",
    tabOff: "#B3B2AD",
    switchOff: "#DCDBD6",
    line: "rgba(0,0,0,0.08)",
    scrim: "rgba(0,0,0,0.32)",
    placeholder: "#A9A8A3",
    tabBar: "rgba(248,247,245,0.94)",
    avatar: "#2E2E32",
    handle: "#DCDBD6",
    white: "#FFFFFF",
  },
  space: {page: 22, group: 18, groupWide: 26, rowMin: 44},
  radius: {card: 18, tile: 14, sheet: 22, alert: 16, pill: 999, field: 12},
  size: {alertWidth: 290, tabBar: 82, hairline: 0.5},
  /** Icon tiles round at 22% of their side. */
  iconRadius: (side: number) => Math.round(side * 0.22),
} as const

export const hubType = {
  pageTitle: {fontSize: 32, fontWeight: "600", letterSpacing: -1.088, lineHeight: 36},
  subTitle: {fontSize: 30, fontWeight: "600", letterSpacing: -0.9, lineHeight: 34},
  readerTitle: {fontSize: 29, fontWeight: "600", lineHeight: 38},
  expTitle: {fontSize: 22, fontWeight: "600", letterSpacing: -0.53, lineHeight: 28},
  sheetTitle: {fontSize: 19, fontWeight: "600", letterSpacing: -0.34, lineHeight: 27.5},
  alertTitle: {fontSize: 17, fontWeight: "600", letterSpacing: -0.2, lineHeight: 24},
  cardTitle: {fontSize: 16, fontWeight: "600", letterSpacing: -0.19, lineHeight: 22},
  row: {fontSize: 15, fontWeight: "400", letterSpacing: -0.12, lineHeight: 21},
  body: {fontSize: 15, fontWeight: "400", lineHeight: 26},
  button: {fontSize: 15, fontWeight: "500", lineHeight: 20},
  smallButton: {fontSize: 13, fontWeight: "500", lineHeight: 18},
  meta: {fontSize: 12, fontWeight: "400", lineHeight: 17},
  note: {fontSize: 13, fontWeight: "400", lineHeight: 22},
  section: {fontSize: 11, fontWeight: "600", letterSpacing: 0.77, lineHeight: 15},
  tab: {fontSize: 10, fontWeight: "400", lineHeight: 13},
} as const

/**
 * 数字、时间、容量一律 Archivo，数字等宽（交付文档「字体」一节）。
 * Chinese has no glyphs in Archivo and Android does not fall back inside one
 * font family, so Archivo is only ever set on text that is digits / Latin —
 * `num()` in components/primitives.tsx splits mixed strings for that.
 */
export const archivoFamily = {400: "Archivo-Regular", 500: "Archivo-Medium", 600: "Archivo-SemiBold"} as const
export type ArchivoWeight = keyof typeof archivoFamily
export const archivo = (weight: ArchivoWeight = 400) => ({fontFamily: archivoFamily[weight]})
export const numeric: {fontVariant: "tabular-nums"[]} = {fontVariant: ["tabular-nums"]}
/** Latin page titles (Experiences / Apps / Assets / Market) are Archivo too. */
export const latinTitle = {...archivo(600), letterSpacing: -1.088}
