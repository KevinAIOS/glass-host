import {useEffect, useState} from "react"
import {AccessibilityInfo, Animated, Easing, Platform} from "react-native"

/** 动效规范：一条曲线、三档时长；收回用同档的 0.75 倍。 */
export const curve = Easing.bezier(0.32, 0.72, 0, 1)
export const duration = {fast: 160, standard: 320, slow: 480} as const
export type Pace = keyof typeof duration
export const closing = (pace: Pace) => Math.round(duration[pace] * 0.75)
/** 「需要你」里回答完的一条：打勾后停这么久再收起。 */
export const answeredHold = 440
/** 进度条走满后停这么久再换状态。 */
export const progressHold = 650
/** 呼吸点：一个周期 2.4 秒，不透明度 1 ↔ 0.35。 */
export const breath = {period: 2400, low: 0.35} as const

let reduced = false
const listeners = new Set<(value: boolean) => void>()
let watching = false
function watch() {
  if (watching) return
  watching = true
  void AccessibilityInfo.isReduceMotionEnabled?.()
    .then((value) => publish(!!value))
    .catch(() => {})
  AccessibilityInfo.addEventListener?.("reduceMotionChanged", (value: boolean) => publish(value))
}
function publish(value: boolean) {
  if (value === reduced) return
  reduced = value
  for (const listener of listeners) listener(value)
}
/** Tests and previews can force the setting. */
export function setReducedMotionForTesting(value: boolean) {
  publish(value)
}
export const isReducedMotion = () => reduced

/** 系统开了「减少动态效果」：所有移动、缩放都换成原地淡入淡出。 */
export function useReducedMotion() {
  const [value, setValue] = useState(reduced)
  useEffect(() => {
    watch()
    listeners.add(setValue)
    setValue(reduced)
    return () => {
      listeners.delete(setValue)
    }
  }, [])
  return value
}

/** The native driver is not available in the web preview harness. */
export const nativeDriver = Platform.OS !== "web"

export function timing(value: Animated.Value, toValue: number, ms: number, delay = 0) {
  return Animated.timing(value, {toValue, duration: ms, delay, easing: curve, useNativeDriver: nativeDriver})
}
/** Opacity fades are linear in the spec's reference implementation. */
export function fade(value: Animated.Value, toValue: number, ms: number, delay = 0) {
  return Animated.timing(value, {toValue, duration: ms, delay, easing: Easing.linear, useNativeDriver: nativeDriver})
}
