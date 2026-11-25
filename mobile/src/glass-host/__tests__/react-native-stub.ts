/**
 * Make `react-native` importable inside `bun test`.
 *
 * Bun cannot parse react-native's Flow-typed entry, so any test that reaches a
 * screen (screens import Pressable/Text/View) dies at import time. Tests used to
 * get away with it only because some *other* file in the same run had already
 * called mock.module("react-native") — which made this file's result depend on
 * what else was running. Import this first instead; it stands on its own.
 *
 * Every export is a placeholder: these tests exercise the pure helpers behind
 * the screens (copy, grouping, sorting), never the rendering.
 */
import {mock} from "bun:test"


const component = (name: string) => {
  const stub = () => null
  Object.defineProperty(stub, "name", {value: name})
  return stub
}

const animatedValue = class {
  constructor(public value = 0) {}
  setValue(next: number) {this.value = next}
  interpolate() {return this}
  addListener() {return "0"}
  removeAllListeners() {}
}

const timing = () => ({start: (done?: () => void) => done?.(), stop() {}, reset() {}})

mock.module("react-native", () => {
  const names = [
    "ActivityIndicator", "FlatList", "Image", "ImageBackground", "KeyboardAvoidingView",
    "Modal", "Pressable", "RefreshControl", "SafeAreaView", "ScrollView", "SectionList",
    "Switch", "Text", "TextInput", "TouchableOpacity", "TouchableWithoutFeedback", "View",
  ]
  const exports: Record<string, unknown> = {}
  for (const name of names) exports[name] = component(name)
  return {
    ...exports,
    Alert: {alert() {}},
    Animated: {...exports, Value: animatedValue, timing, spring: timing, parallel: timing, sequence: timing,
      loop: timing, delay: timing, createAnimatedComponent: (value: unknown) => value, View: component("Animated.View"),
      Text: component("Animated.Text"), ScrollView: component("Animated.ScrollView")},
    Platform: {OS: "ios", select: (choices: Record<string, unknown>) => choices.ios ?? choices.default},
    StyleSheet: {create: <T>(styles: T) => styles, flatten: (style: unknown) => style, hairlineWidth: 1, absoluteFill: {}},
    Dimensions: {get: () => ({width: 390, height: 844, scale: 3, fontScale: 1}), addEventListener: () => ({remove() {}})},
    AppState: {currentState: "active", addEventListener: () => ({remove() {}})},
    Keyboard: {addListener: () => ({remove() {}}), dismiss() {}},
    Linking: {openURL: async () => {}, canOpenURL: async () => true, addEventListener: () => ({remove() {}})},
    LayoutAnimation: {configureNext() {}, Presets: {easeInEaseOut: {}}},
    UIManager: {setLayoutAnimationEnabledExperimental() {}},
    InteractionManager: {runAfterInteractions: (fn: () => void) => {fn(); return {cancel() {}}}},
    PixelRatio: {get: () => 3, getFontScale: () => 1, roundToNearestPixel: (value: number) => Math.round(value)},
    Share: {share: async () => ({action: "sharedAction"})},
    Vibration: {vibrate() {}},
    NativeModules: {},
    Touchable: {Mixin: {}, TOUCH_TARGET_DEBUG: false, renderDebugView: () => null},
    PanResponder: {
      create: () => ({
        panHandlers: {
          onStartShouldSetResponder: () => false, onMoveShouldSetResponder: () => false,
          onResponderGrant: () => {}, onResponderMove: () => {}, onResponderRelease: () => {},
          onResponderTerminate: () => {}, onResponderTerminationRequest: () => true,
          onStartShouldSetResponderCapture: () => false, onMoveShouldSetResponderCapture: () => false,
          onResponderReject: () => {}, onResponderStart: () => {}, onResponderEnd: () => {},
        },
      }),
    },
    I18nManager: {isRTL: false, allowRTL() {}, forceRTL() {}},
    Easing: new Proxy({}, {get: () => (value: number) => value}),
    findNodeHandle: () => null,
    requireNativeComponent: (name: string) => component(name),
    processColor: (color: unknown) => color,
    DeviceEventEmitter: {addListener: () => ({remove() {}}), emit() {}},
    NativeEventEmitter: class {addListener() {return {remove() {}}} removeAllListeners() {}},
    TurboModuleRegistry: {get: () => null, getEnforcing: () => ({})},
    BackHandler: {addEventListener: () => ({remove() {}}), removeEventListener() {}, exitApp() {}},
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false, isScreenReaderEnabled: async () => false,
      addEventListener: () => ({remove() {}}), announceForAccessibility() {},
    },
    useColorScheme: () => "light",
    useWindowDimensions: () => ({width: 390, height: 844, scale: 3, fontScale: 1}),
  }
})

// react-native-svg reaches into react-native's Flow-typed internals, which bun
// cannot parse either. Same deal: the helpers under test never draw anything.
mock.module("react-native-svg", () => {
  const names = ["Svg", "Circle", "Ellipse", "G", "Text", "TSpan", "TextPath", "Path", "Polygon",
    "Polyline", "Line", "Rect", "Use", "Image", "Symbol", "Defs", "LinearGradient", "RadialGradient",
    "Stop", "ClipPath", "Pattern", "Mask", "Marker", "ForeignObject", "SvgXml", "SvgUri",
    "SvgCss", "SvgCssUri", "SvgFromXml", "SvgFromUri", "SvgWithCss", "SvgWithCssUri"]
  const exports: Record<string, unknown> = {default: component("Svg")}
  for (const name of names) exports[name] = component(name)
  return exports
})

// Same reason: it pulls react-native's codegen internals in at import time.
mock.module("react-native-safe-area-context", () => ({
  SafeAreaProvider: component("SafeAreaProvider"),
  SafeAreaView: component("SafeAreaView"),
  SafeAreaInsetsContext: {Provider: component("Provider"), Consumer: component("Consumer")},
  useSafeAreaInsets: () => ({top: 59, bottom: 34, left: 0, right: 0}),
  useSafeAreaFrame: () => ({x: 0, y: 0, width: 390, height: 844}),
  initialWindowMetrics: {insets: {top: 59, bottom: 34, left: 0, right: 0},
    frame: {x: 0, y: 0, width: 390, height: 844}},
}))

// Anything that remembers something on the phone goes through MMKV, which is a
// native module. One in-memory store per id is enough for the pure logic here.
mock.module("react-native-mmkv", () => {
  const stores = new Map<string, Map<string, string | number | boolean>>()
  const createMMKV = ({id = "default"}: {id?: string} = {}) => {
    const values = stores.get(id) ?? new Map()
    stores.set(id, values)
    return {
      set: (key: string, value: string | number | boolean) => void values.set(key, value),
      getString: (key: string) => (typeof values.get(key) === "string" ? (values.get(key) as string) : undefined),
      getNumber: (key: string) => (typeof values.get(key) === "number" ? (values.get(key) as number) : undefined),
      getBoolean: (key: string) => (typeof values.get(key) === "boolean" ? (values.get(key) as boolean) : undefined),
      contains: (key: string) => values.has(key),
      remove: (key: string) => values.delete(key),
      clearAll: () => values.clear(),
      getAllKeys: () => [...values.keys()],
    }
  }
  return {createMMKV, MMKV: class {}, default: {createMMKV}}
})

// Screens may import the native file/share and settings adapters, but these
// tests never call the device. Keep those imports outside the real Expo host.
mock.module("expo-file-system", () => ({File: class {}, Paths: {cache: "file:///cache/"}}))
mock.module("expo-file-system/legacy", () => ({documentDirectory: "file:///test/", cacheDirectory: "file:///cache/"}))
mock.module("react-native-share", () => ({default: {open: async () => ({success: true})}}))
mock.module("expo-localization", () => ({getLocales: () => [{languageCode: "zh"}]}))
mock.module("expo-haptics", () => ({impactAsync: async () => {}, ImpactFeedbackStyle: {Light: "light"}}))
mock.module("expo-audio", () => ({createAudioPlayer: () => ({play() {}, pause() {}, release() {}})}))
mock.module("expo-modules-core", () => ({requireOptionalNativeModule: () => null}))
mock.module("@mentra/crust", () => ({default: {}}))
for (const asset of ["launcher/avatar.png", "glasses/rbm_wayfarer.jpg", "glasses/rbm_headliner.jpg", "glasses/rbm_scriber.jpg", "glasses/rbm_blayzer.jpg", "providers/doubao.png", "providers/qwen.png", "providers/zhipu.png"])
  mock.module(`../../../assets/aios/${asset}`, () => ({default: 1}))
mock.module("../../../modules/engine/src/stores/settings", () => ({
  SETTINGS: new Proxy<Record<string, {key: string}>>({}, {get: (_target, key) => ({key: String(key)})}),
  useSetting: () => [undefined, () => {}],
}))
