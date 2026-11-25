import {expect, mock, test} from "bun:test"
import React, {useState} from "react"

type RenderedNode = {props: {testID?: string; disabled?: boolean; onPress(): void}}
type ReactTestRenderer = {
  root: {findAllByType(type: string): RenderedNode[]}
  toJSON(): unknown
  update(element: React.ReactElement): void
  unmount(): void
}
// The workspace has the renderer runtime but does not install its declaration
// package. Describe only the test API used here without changing dependencies.
const {act, create} = require("../../../node_modules/react-test-renderer") as {
  act(callback: () => void | Promise<void>): Promise<void>
  create(element: React.ReactElement): ReactTestRenderer
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

// Keep real OfflineBlock and TextLink rendering. Only native host views and
// animation facilities are replaced; the tests inspect the actual Pressable.
const animation = () => ({start() {}, stop() {}})
class AnimatedValue {
  constructor(public value = 0) {}
  setValue(value: number) {this.value = value}
  interpolate() {return this}
}
mock.module("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView",
  Image: "Image", TextInput: "TextInput", Switch: "Switch", ActivityIndicator: "ActivityIndicator",
  Animated: {View: "Animated.View", Text: "Animated.Text", Value: AnimatedValue,
    timing: animation, spring: animation, sequence: animation, parallel: animation, loop: animation},
  Easing: {linear: (value: number) => value, bezier: () => (value: number) => value},
  Platform: {OS: "android", select: (choices: Record<string, unknown>) => choices.android ?? choices.default},
  StyleSheet: {hairlineWidth: 0.5},
  AccessibilityInfo: {isReduceMotionEnabled: async () => true, addEventListener: () => ({remove() {}})},
}))
mock.module("../../../assets/aios/launcher/avatar.png", () => ({default: 1}))

const {OfflineBlock} = await import("../components/OfflineBlock")

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => {resolve = yes; reject = no})
  return {promise, resolve, reject}
}
function retry(tree: ReactTestRenderer) {
  const button = tree.root.findAllByType("Pressable")
    .find(node => node.props.testID === "retry")
  if (!button) throw new Error("Retry Pressable is missing")
  return button
}
const shown = (tree: ReactTestRenderer) => JSON.stringify(tree.toJSON())

test("retry immediately reports progress and does not dispatch again while the request is pending", async () => {
  const request = deferred()
  let calls = 0
  let tree!: ReactTestRenderer
  try {
    await act(async () => {tree = create(React.createElement(OfflineBlock, {
      onRetry: () => {calls++; return request.promise},
    }))})
    expect(shown(tree)).toContain("重试")
    expect(retry(tree).props.disabled ?? false).toBe(false)
    await act(async () => {void retry(tree).props.onPress()})
    expect(calls).toBe(1)
    expect(shown(tree)).toContain("正在重试")
    expect(retry(tree).props.disabled).toBe(true)
    // A previously dispatched press must also be guarded while native is busy.
    await act(async () => {void retry(tree).props.onPress()})
    expect(calls).toBe(1)
    await act(async () => {request.resolve(); await request.promise})
    expect(shown(tree)).not.toContain("正在重试")
    expect(retry(tree).props.disabled ?? false).toBe(false)
  } finally {
    request.resolve()
    if (tree) await act(async () => tree.unmount())
  }
})

test("a rejected retry ends progress and preserves an enabled retry entry", async () => {
  const request = deferred()
  let tree!: ReactTestRenderer
  try {
    await act(async () => {tree = create(React.createElement(OfflineBlock, {
      onRetry: () => request.promise,
    }))})
    await act(async () => {void retry(tree).props.onPress()})
    expect(retry(tree).props.disabled).toBe(true)
    await act(async () => {request.reject(new Error("Network request failed")); await request.promise.catch(() => {})})
    expect(shown(tree)).not.toContain("正在重试")
    expect(shown(tree)).toContain("连不上网")
    expect(retry(tree).props.disabled ?? false).toBe(false)
    expect(shown(tree)).toContain("重试")
  } finally {
    request.resolve()
    if (tree) await act(async () => tree.unmount())
  }
})

test("a subsequent successful retry lets the parent replace the notice with recovered content", async () => {
  const attempts = [deferred(), deferred()]
  let calls = 0
  function Screen() {
    const [ready, setReady] = useState(false)
    return ready
      ? React.createElement("Text", {testID: "recovered-experience"}, "药盒提醒")
      : React.createElement(OfflineBlock, {onRetry: async () => {
        await attempts[calls++].promise
        setReady(true)
      }})
  }
  let tree!: ReactTestRenderer
  try {
    await act(async () => {tree = create(React.createElement(Screen))})
    await act(async () => {void retry(tree).props.onPress()})
    await act(async () => {attempts[0].reject(new Error("Network request failed")); await attempts[0].promise.catch(() => {})})
    expect(retry(tree).props.disabled ?? false).toBe(false)
    await act(async () => {void retry(tree).props.onPress()})
    expect(calls).toBe(2)
    expect(retry(tree).props.disabled).toBe(true)
    await act(async () => {attempts[1].resolve(); await attempts[1].promise})
    expect(shown(tree)).toContain("药盒提醒")
    expect(tree.root.findAllByType("Pressable").some(node => node.props.testID === "retry")).toBe(false)
  } finally {
    attempts.forEach(attempt => attempt.resolve())
    if (tree) await act(async () => tree.unmount())
  }
})

test("an ongoing query refresh also disables retry until the parent clears loading", async () => {
  let calls = 0
  const onRetry = async () => {calls++}
  let tree!: ReactTestRenderer
  try {
    await act(async () => {tree = create(React.createElement(OfflineBlock, {onRetry, loading: true}))})
    expect(shown(tree)).toContain("正在重试")
    expect(retry(tree).props.disabled).toBe(true)
    await act(async () => {void retry(tree).props.onPress()})
    expect(calls).toBe(0)
    await act(async () => {tree.update(React.createElement(OfflineBlock, {onRetry, loading: false}))})
    expect(retry(tree).props.disabled ?? false).toBe(false)
    expect(shown(tree)).not.toContain("正在重试")
  } finally {
    if (tree) await act(async () => tree.unmount())
  }
})
