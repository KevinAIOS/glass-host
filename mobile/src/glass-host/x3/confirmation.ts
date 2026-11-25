import {Alert} from "react-native"
import {BgTimer} from "../../../modules/engine/src/utils/timers"
import {waitForX3Confirmation} from "../../../../aios/adapters/x3/confirmation"

export function confirmX3DisplayAccess(): Promise<boolean> {
  return new Promise(resolve => {
    Alert.alert("允许在 X3 上显示内容？", "AIOS 将把你启动的 App 内容显示到眼镜上。你可以在设备功能中撤销显示授权。", [
      {text: "取消", style: "cancel", onPress: () => resolve(false)},
      {text: "允许", onPress: () => resolve(true)},
    ], {cancelable: true, onDismiss: () => resolve(false)})
  })
}

export function confirmX3CameraAccess(): Promise<boolean> {
  return new Promise(resolve => {
    Alert.alert("允许使用 X3 相机？", "你启动的 App 需要使用眼镜相机。你可以随时在设备功能中撤销相机授权。", [
      {text: "取消", style: "cancel", onPress: () => resolve(false)},
      {text: "允许", onPress: () => resolve(true)},
    ], {cancelable: true, onDismiss: () => resolve(false)})
  })
}

export function confirmX3Glasses(name: string, signal: AbortSignal) {
  return waitForX3Confirmation((proceed, cancel) => {
    Alert.alert("在眼镜上确认连接", `正在连接 ${name}。请核对眼镜上显示的是这台手机，轻点镜腿确认，然后点“继续”。`, [
      {text: "取消", style: "cancel", onPress: cancel},
      {text: "继续", onPress: proceed},
    ], {cancelable: true, onDismiss: cancel})
  }, signal, {
    setTimeout: (callback, ms) => BgTimer.setTimeout(callback, ms),
    clearTimeout: handle => BgTimer.clearTimeout(handle as number),
  })
}
