import React, {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from "react"
import {
  Animated,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from "react-native"
import {useSafeAreaInsets} from "react-native-safe-area-context"
import {hub, hubType} from "../theme"
import {closing, duration, fade, timing, useReducedMotion} from "./motion"

const c = hub.color

export type AlertAction = {
  label: string
  /** cancel = 退路（左边）；primary = 品牌色；danger = 红色；strong = 黑色加粗（可恢复的中性动作） */
  role?: "cancel" | "primary" | "danger" | "strong"
  value?: string
}
export type AlertSpec = {title: string; message?: React.ReactNode; actions: AlertAction[]; signal?: AbortSignal}
export type MenuSpec = {
  /** Window rect of the long-pressed element; the menu opens below it. */
  anchor: {x: number; y: number; width: number; height: number}
  preview: React.ReactNode
  previewStyle?: "card" | "floating"
  width?: number
  actions: {label: string; danger?: boolean; value: string}[]
}
type Entry =
  | {id: number; kind: "alert"; spec: AlertSpec; resolve(value: string | undefined): void}
  | {id: number; kind: "sheet"; render(close: () => void): React.ReactNode; onDismiss?(): void; closing?: boolean; presentation: "bottom" | "center"}
  | {id: number; kind: "menu"; spec: MenuSpec; resolve(value: string | undefined): void}

export type Overlay = {
  /** 居中弹窗 · 必须回答。Resolves with the tapped action's value (or label). */
  alert(spec: AlertSpec): Promise<string | undefined>
  /** Shows a backend `needs_confirm` as the centered alert. Resolves true when the user confirms. */
  confirm(spec: {title: string; message: string; action_label: string}, tone?: "primary" | "danger" | "strong"): Promise<boolean>
  /** 底部弹卡 · 可以先不管。Returns a close function. */
  sheet(render: (close: () => void) => React.ReactNode, onDismiss?: () => void, presentation?: "bottom" | "center"): () => void
  /** 长按菜单 */
  menu(spec: MenuSpec): Promise<string | undefined>
}

const OverlayContext = createContext<Overlay | null>(null)
export function useOverlay() {
  const value = useContext(OverlayContext)
  if (!value) throw new Error("useOverlay needs an OverlayProvider")
  return value
}

let nextId = 1
export function OverlayProvider({children}: React.PropsWithChildren) {
  const rootRef = useRef<View>(null)
  const [entries, setEntries] = useState<Entry[]>([])
  const remove = useCallback((id: number) => setEntries((list) => list.filter((e) => e.id !== id)), [])
  const api = useMemo<Overlay>(
    () => ({
      alert: (spec) =>
        new Promise((resolve) => {
          if (spec.signal?.aborted) {resolve(undefined); return}
          const id = nextId++
          const finish = (value: string | undefined) => {
            spec.signal?.removeEventListener("abort", cancel)
            setEntries(list => list.filter(entry => entry.id !== id))
            resolve(value)
          }
          const cancel = () => finish(undefined)
          spec.signal?.addEventListener("abort", cancel, {once: true})
          Keyboard.dismiss()
          setEntries((list) => [...list, {id, kind: "alert", spec, resolve: finish}])
        }),
      confirm: (spec, tone = "strong") =>
        new Promise((resolve) => {
          Keyboard.dismiss()
          setEntries((list) => [
            ...list,
            {
              id: nextId++,
              kind: "alert",
              spec: {
                title: spec.title,
                message: spec.message,
                actions: [
                  {label: "取消", role: "cancel", value: "cancel"},
                  {label: spec.action_label, role: tone, value: "confirm"},
                ],
              },
              resolve: (value) => resolve(value === "confirm"),
            },
          ])
        }),
      sheet: (render, onDismiss, presentation = "bottom") => {
        const id = nextId++
        setEntries((list) => [...list, {id, kind: "sheet", render, onDismiss, presentation}])
        return () => setEntries((list) => list.map((e) => (e.id === id && e.kind === "sheet" ? {...e, closing: true} : e)))
      },
      menu: (spec) =>
        new Promise((resolve) => {
          const show = (rootX: number, rootY: number) =>
            setEntries((list) => [...list, {
              id: nextId++, kind: "menu",
              spec: { ...spec, anchor: {...spec.anchor, x: spec.anchor.x - rootX, y: spec.anchor.y - rootY}},
              resolve,
            }])
          if (rootRef.current) rootRef.current.measureInWindow(show)
          else show(0, 0)
        }),
    }),
    [],
  )
  useEffect(() => {
    if (!entries.length) return
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      const top = entries.at(-1)
      if (top?.kind === "sheet") {
        setEntries((list) => list.map((e) => (e.id === top.id && e.kind === "sheet" ? {...e, closing: true} : e)))
        return true
      }
      if (top) {
        top.resolve(undefined)
        remove(top.id)
      }
      return true
    })
    return () => sub.remove()
  }, [entries, remove])
  return (
    <OverlayContext.Provider value={api}>
      <View ref={rootRef} collapsable={false} style={{flex: 1}}>
        {children}
        {entries.map((entry) =>
          entry.kind === "alert" ? (
            <CenterAlert
              key={entry.id}
              spec={entry.spec}
              onDone={(value) => {
                entry.resolve(value)
                remove(entry.id)
              }}
            />
          ) : entry.kind === "menu" ? (
            <LongPressMenu
              key={entry.id}
              spec={entry.spec}
              onDone={(value) => {
                entry.resolve(value)
                remove(entry.id)
              }}
            />
          ) : entry.presentation === "center" ? (
            <CenterDialog
              key={entry.id}
              closing={!!entry.closing}
              onClosed={() => {
                entry.onDismiss?.()
                remove(entry.id)
              }}>
              {(close) => entry.render(close)}
            </CenterDialog>
          ) : (
            <BottomSheet
              key={entry.id}
              closing={!!entry.closing}
              onClosed={() => {
                entry.onDismiss?.()
                remove(entry.id)
              }}>
              {(close) => entry.render(close)}
            </BottomSheet>
          ),
        )}
      </View>
    </OverlayContext.Provider>
  )
}

function Scrim({opacity, onPress}: {opacity: Animated.Value; onPress?(): void}) {
  return (
    <Animated.View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: c.scrim, opacity}}>
      <Pressable testID="scrim" accessibilityLabel="关闭" style={{flex: 1}} onPress={onPress} />
    </Animated.View>
  )
}

/** 居中弹窗：从 1.1 倍缩回 + 淡入（标准档）；关掉时只淡出（0.24s）。取消在左，动作在右。 */
export function CenterAlert({spec, onDone}: {spec: AlertSpec; onDone(value: string | undefined): void}) {
  const reduce = useReducedMotion()
  const v = useRef(new Animated.Value(0)).current
  const scale = useRef(new Animated.Value(1.1)).current
  const scrim = useRef(new Animated.Value(0)).current
  const done = useRef(false)
  useEffect(() => {
    Animated.parallel([timing(v, 1, duration.standard), timing(scale, 1, duration.standard), fade(scrim, 1, duration.standard)]).start()
  }, [v, scale, scrim])
  const finish = (value: string | undefined) => {
    if (done.current) return
    done.current = true
    Animated.parallel([timing(v, 0, closing("standard")), fade(scrim, 0, closing("standard"))]).start(() => onDone(value))
  }
  return (
    <View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center"}}>
      <Scrim opacity={scrim} />
      <Animated.View
        testID="center-alert"
        accessibilityViewIsModal
        accessibilityRole="alert"
        style={{
          width: hub.size.alertWidth,
          backgroundColor: c.card,
          borderRadius: hub.radius.alert,
          overflow: "hidden",
          opacity: v,
          transform: reduce ? [] : [{scale}],
          shadowColor: "#000",
          shadowOpacity: 0.26,
          shadowRadius: 32,
          shadowOffset: {width: 0, height: 22},
          elevation: 12,
        }}>
        <View style={{paddingTop: 22, paddingHorizontal: 22, paddingBottom: 18}}>
          <Text style={[hubType.alertTitle, {color: c.ink, textAlign: "center"}]}>{spec.title}</Text>
          {spec.message !== undefined && (
            <Text style={{marginTop: 8, fontSize: 13, lineHeight: 21, color: c.sec, textAlign: "center"}}>{spec.message}</Text>
          )}
        </View>
        <View style={{height: hub.size.hairline, backgroundColor: c.line}} />
        <View style={{flexDirection: "row"}}>
          {spec.actions.map((action, i) => {
            const color = action.role === "primary" ? c.accent : action.role === "danger" ? c.red : c.ink
            const bold = action.role !== "cancel"
            return (
              <Pressable
                key={action.label}
                testID={`alert-${action.value ?? action.label}`}
                accessibilityRole="button"
                onPress={() => finish(action.value ?? action.label)}
                style={({pressed}) => ({
                  flex: 1,
                  height: 48,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRightWidth: i === spec.actions.length - 1 ? 0 : hub.size.hairline,
                  borderRightColor: c.line,
                  backgroundColor: pressed ? c.fill2 : "transparent",
                })}>
                <Text style={{fontSize: 17, fontWeight: bold ? "600" : "400", color}}>{action.label}</Text>
              </Pressable>
            )
          })}
        </View>
      </Animated.View>
    </View>
  )
}

/** Urgent inbox questions keep their existing controls inside a centered card. */
export function CenterDialog({children, closing: closingRequested, onClosed}: {
  children(close: () => void): React.ReactNode
  closing?: boolean
  onClosed(): void
}) {
  const reduce = useReducedMotion()
  const insets = useSafeAreaInsets()
  const {width} = useWindowDimensions()
  const opacity = useRef(new Animated.Value(0)).current
  const scale = useRef(new Animated.Value(1.1)).current
  const done = useRef(false)
  const close = useCallback(() => {
    if (done.current) return
    done.current = true
    Keyboard.dismiss()
    fade(opacity, 0, closing("standard")).start(onClosed)
  }, [opacity, onClosed])
  useEffect(() => {
    Animated.parallel([fade(opacity, 1, duration.standard), timing(scale, 1, duration.standard)]).start()
  }, [opacity, scale])
  useEffect(() => {
    if (closingRequested) close()
  }, [closingRequested, close])
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0}}>
      <Scrim opacity={opacity} />
      <View pointerEvents="box-none" style={{flex: 1, alignItems: "center", justifyContent: "center", paddingTop: insets.top + 20, paddingBottom: insets.bottom + 20}}>
        <Animated.View
          testID="center-dialog"
          accessibilityViewIsModal
          accessibilityRole="alert"
          style={{
            width: Math.min(hub.size.alertWidth, width - 40), maxHeight: "100%",
            backgroundColor: c.card, borderRadius: hub.radius.alert, overflow: "hidden",
            opacity, transform: reduce ? [] : [{scale}],
            shadowColor: "#000", shadowOpacity: 0.26, shadowRadius: 32, shadowOffset: {width: 0, height: 22}, elevation: 12,
          }}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{padding: 22}}>
            {children(close)}
          </ScrollView>
        </Animated.View>
      </View>
    </KeyboardAvoidingView>
  )
}

/** 底部弹卡：从下往上滑（标准档 0.32s），收回 0.24s；顶上有拖动条，往下一拉先不管。 */
export function BottomSheet({
  children,
  closing: closingRequested,
  onClosed,
}: {
  children(close: () => void): React.ReactNode
  closing?: boolean
  onClosed(): void
}) {
  const reduce = useReducedMotion()
  const insets = useSafeAreaInsets()
  const {height: screenH} = useWindowDimensions()
  const [h, setH] = useState(screenH)
  const y = useRef(new Animated.Value(1)).current // 1 = fully hidden (translateY = height)
  const drag = useRef(new Animated.Value(0)).current
  const scrim = useRef(new Animated.Value(0)).current
  const measured = useRef(false)
  const done = useRef(false)
  // 键盘: Android 15 draws edge to edge, so the window no longer shrinks for
  // the keyboard and the sheet's input ends up under it. The sheet is lifted
  // by whatever part of the keyboard the window did not make room for.
  const lift = useRef(new Animated.Value(0)).current
  const frame = useRef({rest: 0, now: 0, keyboard: false})
  useEffect(() => {
    if (Platform.OS !== "android") return // iOS: the sheet's own KeyboardAvoidingView pads it
    const shown = Keyboard.addListener("keyboardDidShow", (e) => {
      frame.current.keyboard = true
      requestAnimationFrame(() => {
        const madeRoom = Math.max(0, frame.current.rest - frame.current.now)
        timing(lift, Math.max(0, e.endCoordinates.height - madeRoom), duration.fast).start()
      })
    })
    const hidden = Keyboard.addListener("keyboardDidHide", () => {
      frame.current.keyboard = false
      timing(lift, 0, duration.fast).start()
    })
    return () => {
      shown.remove()
      hidden.remove()
    }
  }, [lift])
  const close = useCallback(() => {
    if (done.current) return
    done.current = true
    Keyboard.dismiss()
    Animated.parallel([timing(y, 1, closing("standard")), fade(scrim, 0, closing("standard"))]).start(() => {
      drag.setValue(0)
      onClosed()
    })
  }, [drag, onClosed, scrim, y])
  useEffect(() => {
    if (closingRequested) close()
  }, [closingRequested, close])
  const onLayout = (e: LayoutChangeEvent) => {
    setH(e.nativeEvent.layout.height)
    if (measured.current) return
    measured.current = true
    Animated.parallel([timing(y, 0, duration.standard), fade(scrim, 1, duration.standard)]).start()
  }
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderMove: (_, g) => drag.setValue(Math.max(0, g.dy)),
        onPanResponderRelease: (_, g) => {
          if (g.dy > 80 || g.vy > 0.8) close()
          else timing(drag, 0, duration.fast).start()
        },
        onPanResponderTerminate: () => timing(drag, 0, duration.fast).start(),
      }),
    [close, drag],
  )
  const translateY = Animated.subtract(Animated.add(y.interpolate({inputRange: [0, 1], outputRange: [0, h]}), drag), lift)
  return (
    <View
      onLayout={(e) => {
        frame.current.now = e.nativeEvent.layout.height
        if (!frame.current.keyboard) frame.current.rest = e.nativeEvent.layout.height
      }}
      style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, justifyContent: "flex-end"}}>
      <Scrim opacity={scrim} onPress={close} />
      <Animated.View
        testID="bottom-sheet"
        accessibilityViewIsModal
        onLayout={onLayout}
        {...pan.panHandlers}
        style={{
          backgroundColor: c.card,
          borderTopLeftRadius: hub.radius.sheet,
          borderTopRightRadius: hub.radius.sheet,
          paddingTop: 10,
          paddingHorizontal: hub.space.page,
          paddingBottom: 30 + insets.bottom,
          shadowColor: "#000",
          shadowOpacity: 0.18,
          shadowRadius: 20,
          shadowOffset: {width: 0, height: -10},
          elevation: 16,
          opacity: reduce ? y.interpolate({inputRange: [0, 1], outputRange: [1, 0]}) : 1,
          transform: reduce ? [] : [{translateY}],
        }}>
        <Pressable accessibilityRole="button" accessibilityLabel="先不管" onPress={close} hitSlop={12}>
          <View style={{width: 38, height: 4, borderRadius: 2, backgroundColor: c.handle, alignSelf: "center", marginBottom: 16}} />
        </Pressable>
        {children(close)}
      </Animated.View>
    </View>
  )
}

/** 长按菜单：被按住的那一项浮起来，下面接一张小菜单。 */
function LongPressMenu({spec, onDone}: {spec: MenuSpec; onDone(value: string | undefined): void}) {
  const v = useRef(new Animated.Value(0)).current
  const reduce = useReducedMotion()
  useEffect(() => {
    timing(v, 1, duration.fast).start()
  }, [v])
  const finish = (value: string | undefined) =>
    fade(v, 0, closing("fast")).start(() => onDone(value))
  const {anchor} = spec
  return (
    <View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0}}>
      <Animated.View style={{position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: c.scrim, opacity: v}}>
        <Pressable testID="menu-scrim" style={{flex: 1}} onPress={() => finish(undefined)} />
      </Animated.View>
      <Animated.View
        style={{
          position: "absolute",
          left: anchor.x,
          top: anchor.y,
          width: anchor.width,
          opacity: v,
          transform: reduce ? [] : [{scale: v.interpolate({inputRange: [0, 1], outputRange: [1, 1.02]})}],
        }}>
        <View style={spec.previewStyle === "floating" ? undefined : {backgroundColor: c.card, borderRadius: hub.radius.tile, overflow: "hidden"}}>
          {spec.preview}
        </View>
        <View
          testID="long-press-menu"
          style={{
            marginTop: 8,
            width: spec.width ?? 180,
            backgroundColor: c.card,
            borderRadius: hub.radius.tile,
            overflow: "hidden",
            shadowColor: "#000",
            shadowOpacity: 0.16,
            shadowRadius: 20,
            shadowOffset: {width: 0, height: 10},
            elevation: 10,
          }}>
          {spec.actions.map((action, i) => (
            <Pressable
              key={action.value}
              testID={`menu-${action.value}`}
              accessibilityRole="button"
              onPress={() => finish(action.value)}
              style={({pressed}) => ({
                paddingVertical: 12,
                paddingHorizontal: 14,
                borderTopWidth: i ? hub.size.hairline : 0,
                borderTopColor: c.line,
                backgroundColor: pressed ? c.fill2 : c.card,
              })}>
              <Text style={{fontSize: 15, color: action.danger ? c.red : c.ink}}>{action.label}</Text>
            </Pressable>
          ))}
        </View>
      </Animated.View>
    </View>
  )
}
