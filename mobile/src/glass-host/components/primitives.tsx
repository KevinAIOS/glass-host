import React, {useEffect, useRef, useState} from "react"
import {
  Animated,
  Easing,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type PressableProps,
  type ScrollViewProps,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native"
import Svg, {Circle, Path, Rect, SvgXml} from "react-native-svg"
import {archivo, hub, hubType, latinTitle, numeric, type ArchivoWeight} from "../theme"
import {appGlyphs, experienceGlyphs, fallbackGlyph, formatGlyphs, homeGlyphs, type Glyph} from "./glyphs"
import {breath, curve, duration, fade, nativeDriver, timing, useReducedMotion} from "./motion"

const c = hub.color

const HAN = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/
const RUN = /([0-9][0-9.,:%]*|[A-Za-z][A-Za-z.'-]*)/g
/** True when a string is safe to render wholly in Archivo (no CJK glyphs). */
export const isLatin = (text: string) => !HAN.test(text)
/**
 * 数字一律 Archivo：splits a mixed string so only the digit / Latin runs get
 * Archivo, because Android does not fall back to a CJK font inside one family.
 */
export function num(text: React.ReactNode, weight: ArchivoWeight = 400): React.ReactNode {
  if (typeof text !== "string" || !text) return text
  if (isLatin(text)) return <Text style={[archivo(weight), numeric]}>{text}</Text>
  const parts = text.split(RUN)
  if (parts.length === 1) return text
  return parts.map((part, i) =>
    i % 2 ? (
      <Text key={i} style={[archivo(weight), numeric]}>
        {part}
      </Text>
    ) : (
      part
    ),
  )
}
/**
 * Reader 的大标题：设计稿用思源宋体。不打包字体，用系统宋体——
 * 安卓的 serif 就是思源宋体（Noto Serif CJK），iOS 用宋体（Songti SC）。
 */
export const serif = Platform.select({ios: "Songti SC", android: "serif", default: "Songti SC, Noto Serif SC, serif"})

// ------------------------------------------------------------------ icons
export function Chevron({color = c.chevron, size = 14}: {color?: string; size?: number}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessibilityElementsHidden>
      <Path d="M9 5l7 7-7 7" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}
export function BackArrow({color = c.accent, size = 17}: {color?: string; size?: number}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessibilityElementsHidden>
      <Path d="M15 5l-7 7 7 7" stroke={color} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}
export function SearchGlyph({color = c.placeholder}: {color?: string}) {
  return (
    <Svg width={16} height={16} viewBox="0 0 24 24" fill="none" accessibilityElementsHidden>
      <Circle cx={11} cy={11} r={6.5} stroke={color} strokeWidth={2} />
      <Path d="M16 16l4.5 4.5" stroke={color} strokeWidth={2} strokeLinecap="round" />
    </Svg>
  )
}
export function ShareGlyph({color = c.sec}: {color?: string}) {
  return (
    <Svg width={19} height={19} viewBox="0 0 24 24" fill="none" accessibilityElementsHidden>
      <Path
        d="M12 15.5V4.2M12 4.2L8.3 7.9M12 4.2l3.7 3.7M5.2 13.8v4.6a1.6 1.6 0 001.6 1.6h10.4a1.6 1.6 0 001.6-1.6v-4.6"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  )
}
export function CheckGlyph({color = c.white, size = 11}: {color?: string; size?: number}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessibilityElementsHidden>
      <Path d="M4.5 12.5l5 5 10-11" stroke={color} strokeWidth={3.4} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}
/** Line-drawn glasses, used in the collapsed top bar and for third-party glasses. */
export function GlassesGlyph({width = 30, color = c.ink}: {width?: number; color?: string}) {
  return (
    <Svg width={width} height={(width * 40) / 120} viewBox="0 0 120 40" fill="none" accessibilityElementsHidden>
      <Rect x={8} y={10} width={44} height={26} rx={11} stroke={color} strokeWidth={3.6} />
      <Rect x={68} y={10} width={44} height={26} rx={11} stroke={color} strokeWidth={3.6} />
      <Path d="M52 20c5-3 11-3 16 0M8 17L1 12M112 17l7-5" stroke={color} strokeWidth={3.6} strokeLinecap="round" />
    </Svg>
  )
}

const slugAliases: Record<string, string> = {
  "gesture-frame": "gesture",
  "live-translate": "translate",
  "social-assist": "social",
  "social-assist-live": "social",
  "life-journal": "journal",
  "shopping-guard": "shop",
  "meeting-notes": "meeting",
}
export function glyphFor(kind: "experience" | "app" | "format", name: string, slug?: string): Glyph {
  if (kind === "app") return appGlyphs[name] ?? fallbackGlyph
  if (kind === "format") return formatGlyphs[name] ?? fallbackGlyph
  return experienceGlyphs[name] ?? (slug && homeGlyphs[slugAliases[slug] ?? ""]) ?? fallbackGlyph
}
/** Experience / App icon: a coloured tile, corners at 22% of the side, white stroke glyph. */
export function IconTile({glyph, size}: {glyph: Glyph; size: number}) {
  const g = Math.round(size * 0.54)
  const xml =
    `<svg viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="${size >= 40 ? 1.7 : 2}" ` +
    `stroke-linecap="round" stroke-linejoin="round">${glyph.svg}</svg>`
  return (
    <View
      accessibilityElementsHidden
      style={{
        width: size,
        height: size,
        borderRadius: hub.iconRadius(size),
        backgroundColor: glyph.bg,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: hub.size.hairline,
        borderColor: "rgba(0,0,0,0.10)",
      }}>
      <SvgXml xml={xml} width={g} height={g} color="#FFFFFF" />
    </View>
  )
}
export const ExperienceIcon = ({name, slug, size, iconUrl}: {name: string; slug?: string; size: number; iconUrl?: string}) => (
  <ProductIcon iconUrl={iconUrl} glyph={glyphFor("experience", name, slug)} size={size} />
)
/**
 * A product's own icon (backend /product-icons/<slug>.png) in the tile's shape;
 * the coloured glyph tile stands in while there is no URL or the image fails.
 */
export function ProductIcon({iconUrl, glyph, size}: {iconUrl?: string; glyph: Glyph; size: number}) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [iconUrl])
  if (!iconUrl || failed) return <IconTile glyph={glyph} size={size} />
  return (
    <View
      accessibilityElementsHidden
      testID="product-icon"
      style={{
        width: size,
        height: size,
        borderRadius: hub.iconRadius(size),
        overflow: "hidden",
        // Behind a loaded picture: cream, so icons drawn with their own rounded tile
        // show no dark rim where their corners are transparent.
        backgroundColor: "#EFEBE0",
        borderWidth: hub.size.hairline,
        borderColor: "rgba(0,0,0,0.10)",
      }}>
      <Image source={{uri: iconUrl}} onError={() => setFailed(true)} style={{width: size, height: size}} resizeMode="cover" />
    </View>
  )
}

// ------------------------------------------------------------------ press feedback
/** 按下反馈：微微变暗、缩到 0.97，快档 0.16s。 */
export function Press({
  children,
  style,
  outerStyle,
  scale = true,
  ...props
}: Omit<PressableProps, "style" | "children"> & {
  children: React.ReactNode
  style?: StyleProp<ViewStyle>
  outerStyle?: StyleProp<ViewStyle>
  scale?: boolean
}) {
  const reduce = useReducedMotion()
  const v = useRef(new Animated.Value(0)).current
  const to = (x: number) => timing(v, x, duration.fast).start()
  return (
    <Pressable
      {...props}
      style={outerStyle}
      onPressIn={(e) => {
        to(1)
        props.onPressIn?.(e)
      }}
      onPressOut={(e) => {
        to(0)
        props.onPressOut?.(e)
      }}>
      <Animated.View
        style={[
          style,
          {
            opacity: v.interpolate({inputRange: [0, 1], outputRange: [props.disabled ? 0.45 : 1, 0.88]}),
            transform: scale && !reduce ? [{scale: v.interpolate({inputRange: [0, 1], outputRange: [1, 0.97]})}] : [],
          },
        ]}>
        {children}
      </Animated.View>
    </Pressable>
  )
}

// ------------------------------------------------------------------ text blocks
export function SectionLabel({title, right, onPress}: {title: string; right?: string | number; onPress?(): void}) {
  const label = (
    <View style={{flexDirection: "row", alignItems: "baseline", gap: 8, paddingHorizontal: 4, paddingBottom: 9}}>
      <Text accessibilityRole="header" style={[hubType.section, {flex: 1, color: c.weak}]}>
        {title}
      </Text>
      {right !== undefined && right !== "" && (
        <Text style={[hubType.meta, numeric, {color: c.weak}]}>{num(String(right))}</Text>
      )}
    </View>
  )
  return onPress ? <Pressable onPress={onPress}>{label}</Pressable> : label
}
export const Gap = ({h}: {h: number}) => <View style={{height: h}} />
export function Note({children, style}: React.PropsWithChildren<{style?: StyleProp<TextStyle>}>) {
  return <Text style={[{fontSize: 12, lineHeight: 21, color: c.weak, paddingHorizontal: 2}, style]}>{children}</Text>
}
export function Body({children, style}: React.PropsWithChildren<{style?: StyleProp<TextStyle>}>) {
  return <Text style={[hubType.body, {color: c.ink}, style]}>{children}</Text>
}

// ------------------------------------------------------------------ rows
export function ListRow({
  title,
  meta,
  left,
  right,
  onPress,
  onLongPress,
  last = false,
  pad = [11, 4],
  titleStyle,
  testID,
  accessibilityLabel,
}: {
  title: React.ReactNode
  meta?: React.ReactNode
  left?: React.ReactNode
  /** Default: a chevron when the row is tappable. Pass null for nothing. */
  right?: React.ReactNode | null
  onPress?(): void
  onLongPress?(): void
  last?: boolean
  pad?: [number, number]
  titleStyle?: StyleProp<TextStyle>
  testID?: string
  accessibilityLabel?: string
}) {
  const trailing = right === undefined ? (onPress ? <Chevron /> : null) : right
  const content = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: pad[0],
        paddingHorizontal: pad[1],
        minHeight: hub.space.rowMin,
        borderBottomWidth: last ? 0 : hub.size.hairline,
        borderBottomColor: c.line,
      }}>
      {left}
      <View style={{flex: 1, minWidth: 0}}>
        {typeof title === "string" ? <Text style={[hubType.row, {color: c.ink}, titleStyle]}>{num(title)}</Text> : title}
        {meta !== undefined && meta !== "" && (
          <Text style={[hubType.meta, {color: c.weak, marginTop: 2}]} numberOfLines={2}>
            {num(meta)}
          </Text>
        )}
      </View>
      {trailing}
    </View>
  )
  if (!onPress && !onLongPress) return <View testID={testID}>{content}</View>
  return (
    <Press
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? (typeof title === "string" ? title : undefined)}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={380}>
      {content}
    </Press>
  )
}
/** Hint text on the right of a row, e.g. 看到外语时. */
export const RowHint = ({children, color = c.weak}: React.PropsWithChildren<{color?: string}>) => (
  <Text style={[hubType.meta, {color, flexShrink: 0}]}>{num(children)}</Text>
)
/** Right side "value ›" as in 它能用的 3 项 ›. */
export const RowValue = ({children}: React.PropsWithChildren) => (
  <View style={{flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0}}>
    <Text style={[{fontSize: 13, color: c.weak}, numeric]}>{num(children)}</Text>
    <Chevron />
  </View>
)

// ------------------------------------------------------------------ buttons
export type PillVariant = "solid" | "outline" | "stop" | "fill" | "danger"
/**
 * 实心赭色 = 这一页的主动作；赭色描边 = 列表里重复出现的同一种主动作；
 * 灰底 = 次要；黑描边 = 中性的停止。
 */
export function Pill({
  label,
  onPress,
  variant = "solid",
  size = "sm",
  testID,
  disabled,
  busy,
  grow,
}: {
  label: string
  onPress?(): void
  variant?: PillVariant
  size?: "sm" | "md" | "lg"
  testID?: string
  disabled?: boolean
  busy?: boolean
  grow?: boolean
}) {
  const color = {solid: c.white, outline: c.accent, stop: c.ink, fill: c.ink, danger: c.white}[variant]
  const bg = {solid: c.accent, outline: "transparent", stop: "transparent", fill: c.fill, danger: c.red}[variant]
  const border = variant === "outline" ? c.accent : variant === "stop" ? c.ink : undefined
  const pad = size === "lg" ? [12, 24] : size === "md" ? [8, 20] : border ? [5, 15] : [7, 16]
  return (
    <Press
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{disabled: !!disabled, busy: !!busy}}
      disabled={disabled || busy}
      onPress={onPress}
      style={[
        {
          flexShrink: 0,
          paddingVertical: pad[0],
          paddingHorizontal: pad[1],
          borderRadius: hub.radius.pill,
          backgroundColor: bg,
          borderWidth: border ? 1.5 : 0,
          borderColor: border,
          alignItems: "center",
          justifyContent: "center",
          minWidth: busy ? 64 : undefined,
        },
        grow ? {flex: 1} : null,
      ]}>
      <View style={{flexDirection: "row", alignItems: "center", gap: 8}}>
        {busy && <Spinner color={color} />}
        <Text
          style={[
            size === "sm" ? hubType.smallButton : hubType.button,
            {color, fontWeight: variant === "fill" && size !== "sm" ? "500" : "500"},
          ]}>
          {num(label, 500)}
        </Text>
      </View>
    </Press>
  )
}
/** 一次性的转圈：装完就停，不做循环动画以外的东西。 */
export function Spinner({color = c.accent, size = 14}: {color?: string; size?: number}) {
  const v = useRef(new Animated.Value(0)).current
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(v, {toValue: 1, duration: 800, easing: Easing.linear, useNativeDriver: nativeDriver}))
    loop.start()
    return () => loop.stop()
  }, [v])
  return (
    <Animated.View
      accessibilityLabel="进行中"
      style={{transform: [{rotate: v.interpolate({inputRange: [0, 1], outputRange: ["0deg", "360deg"]})}]}}>
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path d="M12 3a9 9 0 019 9" stroke={color} strokeWidth={2.6} strokeLinecap="round" />
      </Svg>
    </Animated.View>
  )
}
/** Big text button in a card, e.g. 卸载会议理解 (red) or 断开连接. */
export function CardButton({
  label,
  onPress,
  danger,
  testID,
  busy,
  disabled,
}: {
  label: string
  onPress(): void
  danger?: boolean
  testID?: string
  busy?: boolean
  disabled?: boolean
}) {
  const off = !!disabled || !!busy
  return (
    <Press
      testID={testID}
      scale={false}
      accessibilityRole="button"
      accessibilityState={{disabled: off, busy: !!busy}}
      disabled={off}
      onPress={onPress}
      style={{backgroundColor: c.card, borderRadius: hub.radius.tile, overflow: "hidden", opacity: disabled && !busy ? 0.45 : 1}}>
      <View style={{flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 12, paddingHorizontal: 14}}>
        {busy && <Spinner color={danger ? c.red : c.ink} />}
        <Text style={{fontSize: 15, textAlign: "center", color: danger ? c.red : c.ink}}>{label}</Text>
      </View>
    </Press>
  )
}
/** Plain text link, e.g. 看看还有什么 / 重试. */
export function TextLink({
  label,
  onPress,
  color = c.accent,
  testID,
  size = 14,
  disabled = false,
}: {
  label: string
  onPress(): void
  color?: string
  testID?: string
  size?: number
  disabled?: boolean
}) {
  return (
    <Pressable testID={testID} accessibilityRole="link" accessibilityState={{disabled}} disabled={disabled} onPress={onPress} hitSlop={10}>
      <Text style={{fontSize: size, color}}>{label}</Text>
    </Pressable>
  )
}

// ------------------------------------------------------------------ controls
/** 开关用系统自带控件，只换颜色。 */
export function HubSwitch({
  value,
  onChange,
  testID,
  label,
  disabled,
}: {
  value: boolean
  onChange(value: boolean): void
  testID?: string
  label: string
  disabled?: boolean
}) {
  return (
    <Switch
      testID={testID}
      accessibilityLabel={label}
      value={value}
      disabled={disabled}
      onValueChange={onChange}
      trackColor={{false: c.switchOff, true: c.accent}}
      thumbColor={c.white}
      ios_backgroundColor={c.switchOff}
    />
  )
}
/** 单选圆圈只用在「实时」这类一次只能开一个的地方。 */
export function Radio({on, onPress, label, testID}: {on: boolean; onPress(): void; label: string; testID?: string}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{checked: on}}
      hitSlop={10}
      onPress={onPress}
      style={{
        width: 24,
        height: 24,
        borderRadius: 12,
        borderWidth: on ? 2 : 1.5,
        borderColor: on ? c.accent : c.chevron,
        alignItems: "center",
        justifyContent: "center",
      }}>
      {on && <View style={{width: 12, height: 12, borderRadius: 6, backgroundColor: c.accent}} />}
    </Pressable>
  )
}

// ------------------------------------------------------------------ tags
/** 灰色是类型和分类，不能点。 */
export const Tag = ({label}: {label: string}) => (
  <View style={{paddingVertical: 4, paddingHorizontal: 10, borderRadius: hub.radius.pill, backgroundColor: c.fill2}}>
    <Text style={{fontSize: 11, lineHeight: 15, color: c.sec}}>{label}</Text>
  </View>
)
/** 蓝色只给开发者名字，点了进开发者主页。 */
export function DevTag({name, onPress, plain}: {name: string; onPress(): void; plain?: boolean}) {
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`开发者 ${name}`}
      onPress={onPress}
      hitSlop={8}
      style={
        plain ? undefined : {paddingVertical: 4, paddingHorizontal: 10, borderRadius: hub.radius.pill, backgroundColor: c.devBg}
      }>
      <Text style={{fontSize: plain ? 13 : 11, lineHeight: plain ? 18 : 15, color: c.devInk}}>{plain ? name : `@${name}`}</Text>
    </Pressable>
  )
}

// ------------------------------------------------------------------ page chrome
/**
 * 头像. With a 称呼: its first character, white on the dark disc. Without one:
 * AIOS's own icon (Kevin, 2026-09-27: the grey person looked bad). Never a photo.
 */
const DEFAULT_AVATAR = require("../../../assets/aios/launcher/avatar.png")
export function Avatar({letter, onPress, size = 30}: {letter?: string | null; onPress?(): void; size?: number}) {
  const named = !!letter?.trim()
  const face = (
    <View
      testID={named ? "avatar-named" : "avatar-empty"}
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: named ? c.avatar : c.fill,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}>
      {named ? (
        <Text style={{color: c.white, fontSize: Math.round(size * 0.4), fontWeight: "600"}}>{letter}</Text>
      ) : (
        <Image source={DEFAULT_AVATAR} style={{width: size, height: size}} accessibilityElementsHidden />
      )}
    </View>
  )
  return onPress ? (
    <Pressable testID="avatar" accessibilityRole="button" accessibilityLabel="账号" hitSlop={8} onPress={onPress}>
      {face}
    </Pressable>
  ) : (
    face
  )
}
export function BigTitle({title, right}: {title: string; right?: React.ReactNode}) {
  return (
    <View style={{paddingTop: 6, paddingHorizontal: hub.space.page, paddingBottom: 18, flexDirection: "row", alignItems: "center", gap: 12}}>
      <Text
        accessibilityRole="header"
        style={[hubType.pageTitle, isLatin(title) ? latinTitle : null, {flex: 1, color: c.ink}]}
        numberOfLines={1}>
        {title}
      </Text>
      {right}
    </View>
  )
}
export function NavBack({label, onPress, right}: {label: string; onPress(): void; right?: React.ReactNode}) {
  return (
    <View style={{paddingTop: 2, paddingBottom: 10, paddingHorizontal: hub.space.page, flexDirection: "row", alignItems: "center"}}>
      <Pressable
        testID="back"
        accessibilityRole="button"
        accessibilityLabel={`返回${label}`}
        hitSlop={12}
        onPress={onPress}
        style={{flexDirection: "row", alignItems: "center", gap: 4, flex: 1, minHeight: 28}}>
        <BackArrow />
        <Text style={{fontSize: 15, color: c.accent}}>{label}</Text>
      </Pressable>
      {right}
    </View>
  )
}
export function Card({children, style, radius = hub.radius.card}: React.PropsWithChildren<{style?: StyleProp<ViewStyle>; radius?: number}>) {
  return <View style={[{backgroundColor: c.card, borderRadius: radius, overflow: "hidden"}, style]}>{children}</View>
}
/** Scrolling page body with the 22pt page gutter. */
export const Page = React.forwardRef<ScrollView, ScrollViewProps & {gutter?: boolean}>(function Page(
  {children, gutter = true, contentContainerStyle, ...props},
  ref,
) {
  return (
    <ScrollView
      ref={ref}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      {...props}
      contentContainerStyle={[{paddingHorizontal: gutter ? hub.space.page : 0, paddingBottom: 32}, contentContainerStyle]}>
      {children}
    </ScrollView>
  )
})
export function SearchBox({
  placeholder,
  value,
  onChangeText,
  onFocus,
  onCancel,
  autoFocus,
  testID,
}: {
  placeholder: string
  value?: string
  onChangeText?(text: string): void
  onFocus?(): void
  onCancel?(): void
  autoFocus?: boolean
  testID?: string
}) {
  return (
    <View style={{flexDirection: "row", alignItems: "center", gap: 12}}>
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 14,
          minHeight: 44,
          backgroundColor: c.card,
          borderRadius: hub.radius.field,
        }}>
        <SearchGlyph />
        <TextInput
          testID={testID}
          value={value}
          onChangeText={onChangeText}
          onFocus={onFocus}
          autoFocus={autoFocus}
          placeholder={placeholder}
          placeholderTextColor={c.placeholder}
          selectionColor={c.accent}
          returnKeyType="search"
          style={{flex: 1, fontSize: 15, color: c.ink, paddingVertical: 11}}
          accessibilityLabel={placeholder}
        />
      </View>
      {onCancel && <TextLink label="取消" color={c.sec} size={15} onPress={onCancel} testID="search-cancel" />}
    </View>
  )
}
export function Chips({items, active, onChange}: {items: string[]; active: string; onChange(item: string): void}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{gap: 6, paddingHorizontal: hub.space.page}}>
      {items.map((item) => {
        const on = item === active
        return (
          <Pressable
            key={item}
            testID={`chip-${item}`}
            accessibilityRole="tab"
            accessibilityState={{selected: on}}
            onPress={() => onChange(item)}
            style={{
              paddingVertical: 6,
              paddingHorizontal: 13,
              borderRadius: hub.radius.pill,
              backgroundColor: on ? c.ink : c.card,
            }}>
            <Text style={{fontSize: 13, lineHeight: 18, color: on ? c.white : c.ink}}>{item}</Text>
          </Pressable>
        )
      })}
    </ScrollView>
  )
}

// ------------------------------------------------------------------ status
/** 全 App 唯一的循环动画：「正在工作」的赭色小点，2.4 秒一次呼吸。 */
export function BreathingDot({size = 7, running = true}: {size?: number; running?: boolean}) {
  const reduce = useReducedMotion()
  const v = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (reduce || !running) {
      v.setValue(1)
      return
    }
    const half = breath.period / 2
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, {toValue: breath.low, duration: half, easing: easeInOut, useNativeDriver: nativeDriver}),
        Animated.timing(v, {toValue: 1, duration: half, easing: easeInOut, useNativeDriver: nativeDriver}),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [reduce, running, v])
  return (
    <Animated.View
      testID="breathing-dot"
      accessibilityElementsHidden
      style={{width: size, height: size, borderRadius: size / 2, backgroundColor: c.accent, opacity: v}}
    />
  )
}
const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
/** 进度平滑往前走，不一格一格跳。 */
export function ProgressBar({value, initialValue = value}: {value: number; initialValue?: number}) {
  const v = useRef(new Animated.Value(initialValue)).current
  useEffect(() => {
    Animated.timing(v, {toValue: value, duration: duration.standard, easing: curve, useNativeDriver: false}).start()
  }, [v, value])
  return (
    <View style={{height: 4, borderRadius: 2, backgroundColor: c.fill, overflow: "hidden"}}>
      <Animated.View
        style={{
          height: 4,
          borderRadius: 2,
          backgroundColor: c.accent,
          width: v.interpolate({inputRange: [0, 1], outputRange: ["0%", "100%"], extrapolate: "clamp"}),
        }}
      />
    </View>
  )
}
/** Fades its children in on mount (used for in-place filter changes). */
export function FadeIn({children, style, deps = []}: React.PropsWithChildren<{style?: StyleProp<ViewStyle>; deps?: unknown[]}>) {
  const v = useRef(new Animated.Value(0)).current
  useEffect(() => {
    v.setValue(0)
    fade(v, 1, duration.fast).start()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return <Animated.View style={[style, {opacity: v}]}>{children}</Animated.View>
}
/** Centered empty / offline state. */
export function EmptyState({
  title,
  body,
  action,
  onAction,
  actionColor = c.accent,
}: {
  title: string
  body?: string
  action?: string
  onAction?(): void
  actionColor?: string
}) {
  return (
    <View style={{alignItems: "center", justifyContent: "center", paddingVertical: 60}}>
      <Text style={{fontSize: 17, fontWeight: "600", letterSpacing: -0.25, color: c.ink, textAlign: "center"}}>{title}</Text>
      {!!body && (
        <Text style={{marginTop: 8, fontSize: 13, lineHeight: 22, color: c.sec, maxWidth: 250, textAlign: "center"}}>{body}</Text>
      )}
      {!!action && onAction && (
        <View style={{marginTop: 18}}>
          <TextLink label={action} onPress={onAction} color={actionColor} testID="empty-action" />
        </View>
      )}
    </View>
  )
}
export const hairline = StyleSheet.hairlineWidth
