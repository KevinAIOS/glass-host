import React, {useEffect, useMemo, useRef, useState} from "react"
import {Animated, PanResponder, View, useWindowDimensions} from "react-native"
import {hub} from "../theme"
import {closing, duration, fade, timing, useReducedMotion} from "./motion"

type Page = {key: string; node: React.ReactNode}
type Transition = {kind: "push" | "pop"; from: Page[]; to: Page[]} | null

/**
 * 换页：进下一层时新页从右边推进来，旧页往左退三成；返回反过来。
 * 支持从屏幕左边缘右滑返回。减少动效时直接淡入。
 * Pages stay mounted while they are in the stack so going back keeps scroll and input state.
 */
export function StackView({pages, onBack}: {pages: Page[]; onBack(): void}) {
  const {width} = useWindowDimensions()
  const reduce = useReducedMotion()
  const [shown, setShown] = useState<Page[]>(pages)
  const [transition, setTransition] = useState<Transition>(null)
  const progress = useRef(new Animated.Value(1)).current // 1 = top page fully in
  const interactive = useRef(false)

  useEffect(() => {
    const prevKeys = shown.map((p) => p.key)
    const nextKeys = pages.map((p) => p.key)
    if (prevKeys.join("|") === nextKeys.join("|")) {
      setShown(pages)
      return
    }
    const isPush = nextKeys.length > prevKeys.length && prevKeys.every((k, i) => nextKeys[i] === k)
    const isPop = nextKeys.length < prevKeys.length && nextKeys.every((k, i) => prevKeys[i] === k)
    if (isPush) {
      setShown(pages)
      setTransition({kind: "push", from: shown, to: pages})
      progress.setValue(0)
      timing(progress, 1, duration.standard).start(() => setTransition(null))
    } else if (isPop) {
      if (interactive.current) {
        interactive.current = false
        setShown(pages)
        return
      }
      setTransition({kind: "pop", from: shown, to: pages})
      progress.setValue(1)
      timing(progress, 0, closing("standard")).start(() => {
        setTransition(null)
        setShown(pages)
      })
    } else {
      // Tab switch or replace: no animation.
      setTransition(null)
      setShown(pages)
      progress.setValue(1)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages])

  const all = transition?.kind === "pop" ? transition.from : shown
  const topIndex = all.length - 1
  const animating = !!transition

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, g) => g.dx > 8 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
        onPanResponderGrant: () => {
          progress.stopAnimation()
        },
        onPanResponderMove: (_, g) => progress.setValue(Math.max(0, Math.min(1, 1 - g.dx / width))),
        onPanResponderRelease: (_, g) => {
          if (g.dx > width * 0.35 || g.vx > 0.5) {
            timing(progress, 0, closing("standard")).start(() => {
              interactive.current = true
              onBack()
            })
          } else timing(progress, 1, duration.fast).start()
        },
        onPanResponderTerminate: () => timing(progress, 1, duration.fast).start(),
      }),
    [onBack, progress, width],
  )

  return (
    <View style={{flex: 1, backgroundColor: hub.color.bg, overflow: "hidden"}}>
      {all.map((page, index) => {
        const isTop = index === topIndex
        const isUnder = index === topIndex - 1
        let style: object = {}
        if (animating && isTop && topIndex > 0) {
          style = reduce
            ? {opacity: progress}
            : {transform: [{translateX: progress.interpolate({inputRange: [0, 1], outputRange: [width, 0]})}]}
        } else if (animating && isUnder) {
          style = reduce
            ? {}
            : {transform: [{translateX: progress.interpolate({inputRange: [0, 1], outputRange: [0, -0.3 * width]})}]}
        }
        return (
          <Animated.View
            key={page.key}
            pointerEvents={isTop ? "auto" : "none"}
            importantForAccessibility={isTop ? "auto" : "no-hide-descendants"}
            accessibilityElementsHidden={!isTop}
            style={[
              {position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: hub.color.bg},
              // Only the top page and the one under it are ever visible.
              index < topIndex - 1 ? {opacity: 0} : null,
              style,
              isTop && topIndex > 0
                ? {shadowColor: "#000", shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: {width: -4, height: 0}}
                : null,
            ]}>
            {page.node}
          </Animated.View>
        )
      })}
      {topIndex > 0 && !animating && (
        <View {...pan.panHandlers} style={{position: "absolute", left: 0, top: 0, bottom: 0, width: 24}} />
      )}
    </View>
  )
}

/** Fades a whole view in once (used when switching to a page with reduce motion, or for tab roots). */
export function useFadeIn() {
  const v = useRef(new Animated.Value(0)).current
  useEffect(() => {
    fade(v, 1, duration.fast).start()
  }, [v])
  return v
}
